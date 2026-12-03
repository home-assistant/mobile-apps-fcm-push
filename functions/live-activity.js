'use strict';

const CLEAR_NOTIFICATION = 'clear_notification';
const APNS_MAX_PAYLOAD_BYTES = 4096;
const LiveActivityEvent = Object.freeze({
  START: 'start',
  UPDATE: 'update',
  END: 'end',
});
const LiveActivityApsKey = Object.freeze({
  ATTRIBUTES_TYPE: 'attributes-type',
  CONTENT_STATE: 'content-state',
  DISMISSAL_DATE: 'dismissal-date',
  INTERRUPTION_LEVEL: 'interruption-level',
  RELEVANCE_SCORE: 'relevance-score',
  STALE_DATE: 'stale-date',
});

// 'attributes-type' must exactly match the Swift struct name registered with ActivityKit.
// APNs uses it to look up the registered type on the device, so this value is case-sensitive
// and cannot change after the app has shipped.
const ATTRIBUTES_TYPE = 'HALiveActivityAttributes';

// APNs delivery priority for Live Activity pushes. 10 means "send immediately" (the highest
// priority); it is a string because APNs transmits header values as strings.
const APNS_PRIORITY_IMMEDIATE = '10';

// Power-conserving priority used for silent (non-urgent) updates; APNs may delay or coalesce them. (https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications#Determine-the-update-frequency)
const APNS_PRIORITY_LOW = '5';

// FCM analytics label used to identify Live Activity pushes in Firebase reporting.
const ANALYTICS_LABEL = 'iOSLiveActivityV1';

module.exports = { createPayload };

// Builds an FCM-compatible payload for Live Activity push notifications.
//
// The liveActivityToken field (camelCase) is required by Firebase Admin SDK v13.5.0+.
// When present in the apns config, FCM automatically sets apns-push-type: liveactivity
// and routes the notification to APNs correctly. No APNs credentials, HTTP/2 sessions,
// or environment routing are needed — FCM handles it all.
function createPayload(req) {
  const { data = {} } = req.body;
  const event = data.event ?? LiveActivityEvent.UPDATE;
  const now = Math.floor(Date.now() / 1000);

  const aps = {
    timestamp: now,
    event,
  };

  // content-state is required for start and update; send for end as well so the
  // activity can display final state before dismissal.
  const contentState = buildContentState(req.body, data);
  aps[LiveActivityApsKey.CONTENT_STATE] = contentState;

  if (event === LiveActivityEvent.START) {
    // Push-to-start requires the static attributes that were registered with the activity.
    aps[LiveActivityApsKey.ATTRIBUTES_TYPE] = ATTRIBUTES_TYPE;
    aps.attributes = {
      tag: data.tag ?? '',
      title: req.body.title ?? '',
      started_at: now,
    };
    // Server that started the activity, so a tap can open the originating server when the
    // user has several. Only sent when present; the iOS attribute is optional for compatibility.
    const startWebhookId = req.body.registration_info && req.body.registration_info.webhook_id;
    if (startWebhookId) {
      aps.attributes.webhook_id = startWebhookId;
    }
  }

  if (event === LiveActivityEvent.END) {
    aps[LiveActivityApsKey.DISMISSAL_DATE] = data.dismissal_date ?? now;
  }

  if (data.stale_date !== undefined) {
    aps[LiveActivityApsKey.STALE_DATE] = data.stale_date;
  }

  const relevanceScore = clampRelevanceScore(data.relevance_score);
  if (relevanceScore !== undefined) {
    aps[LiveActivityApsKey.RELEVANCE_SCORE] = relevanceScore;
  }

  if (data.alert) {
    aps.alert = data.alert;
    if (data.alert_sound) {
      aps.sound = data.alert_sound;
    }
  } else if (event === LiveActivityEvent.START) {
    // Start events always carry an alert so the user sees the activity launch.
    aps.alert = buildAlert(req.body);
  } else if (event === LiveActivityEvent.UPDATE) {
    if (data.silent === true) {
      // silent: true — title-only alert keeps fast APNs delivery without triggering the chime.
      aps.alert = { title: '' };
    } else {
      aps.alert = buildAlert(req.body);
    }
  } else if (event === LiveActivityEvent.END) {
    aps.alert = buildAlert(req.body);
  }

  // An ended activity can stay visible until its dismissal date.
  if (event === LiveActivityEvent.START || event === LiveActivityEvent.UPDATE) {
    // Local Push reads the notification's flat actions list.
    const actions = buildActions(data.actions);
    if (actions.length > 0) {
      contentState.actions = actions;
      // Preserve the rest of the payload by dropping trailing buttons first.
      while (
        actions.length > 0 &&
        Buffer.byteLength(JSON.stringify({ aps })) > APNS_MAX_PAYLOAD_BYTES
      ) {
        actions.pop();
      }
      if (actions.length === 0) delete contentState.actions;
    }
  }

  if (process.env.DEBUG === 'true') {
    console.info(
      '[live-activity]',
      JSON.stringify({
        mode: 'live_activity',
        event,
        tag: data.tag ?? null,
        activity_id: data.activity_id ?? null,
        has_alert: Boolean(aps.alert),
        interruption_level: aps[LiveActivityApsKey.INTERRUPTION_LEVEL] ?? null,
        content_state_keys: Object.keys(contentState),
        dismissal_date: aps[LiveActivityApsKey.DISMISSAL_DATE] ?? null,
      }),
    );
  }

  // Silent updates are non-urgent, so let APNs deliver them at a power-conserving priority. Starts
  // and ends always go out at the immediate priority so the activity appears and dismisses promptly.
  const isSilentUpdate = event === LiveActivityEvent.UPDATE && data.silent === true;
  const headers = {
    'apns-priority': isSilentUpdate ? APNS_PRIORITY_LOW : APNS_PRIORITY_IMMEDIATE,
  };

  // Coalesce duplicate start pushes for the same activity. If several starts for the same
  // activity are queued by APNs while the device is offline, the collapse identifier makes
  // APNs deliver only the most recent one, so the user ends up with a single Live Activity
  // instead of several. Scoped to start events on purpose: updates and ends must each be
  // delivered so the activity reflects its latest state and can be dismissed.
  // Only set when a tag is present: APNs rejects an empty apns-collapse-id header value.
  if (event === LiveActivityEvent.START && data.tag) {
    headers['apns-collapse-id'] = data.tag;
  }

  const payload = {
    apns: {
      // The liveActivityToken (camelCase) tells Firebase Admin SDK v13.5.0+ to route
      // this message as a Live Activity notification. FCM automatically sets the
      // apns-push-type: liveactivity header and the correct apns-topic suffix.
      liveActivityToken: req.body.live_activity_token,
      headers,
      payload: {
        aps,
      },
    },
    fcm_options: {
      analytics_label: ANALYTICS_LABEL,
    },
  };

  return {
    updateRateLimits: true,
    payload,
  };
}

function clampRelevanceScore(value) {
  let score;
  if (typeof value === 'number') {
    score = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    score = Number(value);
  } else {
    return undefined;
  }
  if (!Number.isFinite(score)) {
    return undefined;
  }
  return Math.min(Math.max(score, 0), 1);
}

function buildAlert(body) {
  return {
    title: body.title ?? '',
    body: body.message !== CLEAR_NOTIFICATION ? (body.message ?? '') : '',
  };
}

// Builds the content-state object that APNs delivers to the app's Live Activity widget.
// Each field maps to a property in the Swift HALiveActivityContentState Codable struct.
// Only recognized fields are forwarded — extra keys would cause APNs to reject the payload.
function buildContentState(body, data) {
  const state = {};

  // Top-level message field is the primary text. Do not render command strings.
  // The Swift ContentState requires message, so send an empty string if HA omitted it.
  if (body.message !== undefined && body.message !== CLEAR_NOTIFICATION) {
    state.message = body.message;
  } else {
    state.message = '';
  }

  if (body.title !== undefined) state.title = body.title;
  if (data.critical_text !== undefined) state.critical_text = data.critical_text;
  if (data.progress !== undefined) state.progress = data.progress;
  if (data.progress_max !== undefined) state.progress_max = data.progress_max;
  if (data.chronometer !== undefined) state.chronometer = data.chronometer;
  if (data.notification_icon !== undefined) state.icon = data.notification_icon;
  if (data.notification_icon_color !== undefined) state.color = data.notification_icon_color;
  if (data.background_color !== undefined) state.background_color = data.background_color;
  if (data.text_color !== undefined) state.text_color = data.text_color;
  if (data.progress_bar_color !== undefined) state.progress_bar_color = data.progress_bar_color;
  if (data.progress_bar_direction !== undefined)
    state.progress_bar_direction = data.progress_bar_direction;
  if (data.url !== undefined) state.url = data.url;
  if (data.when !== undefined) {
    state.countdown_end = data.when_relative
      ? Math.floor(Date.now() / 1000) + data.when
      : data.when;
  }

  if (data.content_state) {
    const cs = data.content_state;
    if (cs.title !== undefined) state.title = cs.title;
    if (cs.message !== undefined) state.message = cs.message;
    if (cs.critical_text !== undefined) state.critical_text = cs.critical_text;
    if (cs.progress !== undefined) state.progress = cs.progress;
    if (cs.progress_max !== undefined) state.progress_max = cs.progress_max;
    if (cs.chronometer !== undefined) state.chronometer = cs.chronometer;
    if (cs.countdown_end !== undefined) state.countdown_end = cs.countdown_end;
    if (cs.icon !== undefined) state.icon = cs.icon;
    if (cs.color !== undefined) state.color = cs.color;
    if (cs.background_color !== undefined) state.background_color = cs.background_color;
    if (cs.text_color !== undefined) state.text_color = cs.text_color;
    if (cs.progress_bar_color !== undefined) state.progress_bar_color = cs.progress_bar_color;
    if (cs.progress_bar_direction !== undefined)
      state.progress_bar_direction = cs.progress_bar_direction;
    if (cs.url !== undefined) state.url = cs.url;
  }

  return state;
}

// Forward event buttons only. Bound their contribution to the ActivityKit payload and omit
// notification options that content-state does not use.
function buildActions(input) {
  if (!Array.isArray(input)) return [];

  const seen = new Set();
  const actions = [];
  for (const entry of input) {
    const { action, title, icon, show_title, authentication_required, uri, url, behavior } =
      entry ?? {};
    if (
      typeof action !== 'string' ||
      action.trim() === '' ||
      Buffer.byteLength(action) > 64 ||
      action === 'URI' ||
      action.toLowerCase() === 'reply' ||
      typeof title !== 'string' ||
      title.trim() === '' ||
      Buffer.byteLength(title) > 96 ||
      uri !== undefined ||
      url !== undefined ||
      (typeof behavior === 'string' && behavior.toLowerCase() === 'textinput') ||
      seen.has(action.normalize('NFC'))
    )
      continue;

    seen.add(action.normalize('NFC'));
    const button = { action, title };
    if (typeof icon === 'string' && Buffer.byteLength(icon) <= 96) button.icon = icon;
    if (typeof show_title === 'boolean') button.show_title = show_title;
    if (authentication_required === false) button.authentication_required = false;
    actions.push(button);
    if (actions.length === 3) break;
  }
  return actions;
}
