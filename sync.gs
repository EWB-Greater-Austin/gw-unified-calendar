// ** CONSTANTS ** //


// Sync Events
var UNIFIED_CAL_ID     = 'c_0537251faa40b34a31272711a6f62423885368638d451a8b0f5e1fcff75ee37c@group.calendar.google.com';
var GROUP_EMAIL        = 'internal@ewbgreateraustin.org';


// ** MAIN SCRIPT LOGIC ** //


// Entry point — runs daily via trigger (~3am).
function sync() {
  var members = getGroupMembers(); // Get all EWBGA members in our Google Workspace
  members.forEach(function(member) {
    try {
      syncMember(member);
    } catch (e) {
      console.error('Failed syncing events for ' + member.email + ': ' + e);
    }
  });
}

function syncMember(member) {
  
  // Form params for Events query
  // Fetch 30 days back through 60 days forward.
  // Cancelled events will come back in responses, but once we've passed the time window, they will no longer appear
  var params    = { singleEvents: true, maxResults: 500 }; // Leave maxResults high in case many events are created in the window and deleted for whatever reason (we want to catch and delete all of them)
  var now = new Date();
  var start = new Date(now); start.setDate(start.getDate() - 30);
  var end   = new Date(now); end.setDate(end.getDate() + 60);
  params.timeMin = start.toISOString();
  params.timeMax = end.toISOString();
  params.orderBy = 'startTime';
  params.showDeleted = true;

  var pageToken;

  do {
    if (pageToken) params.pageToken = pageToken; // Continue fetching events while pageToken comes back (pointer to the next page for more events)
    var resp;
    try {
      resp = Calendar.Events.list(member.email, params);
    } catch (e) {
      throw e;
    }

    (resp.items || [])
      // Since multiple internal members can be invited to the same event, filter for events for which the member is the organizer
      // That way, the event only appears once on the calendar
      .filter(event => event.organizer.self)
      .forEach(function(event) {
      console.log(`${event.start.dateTime} - ${event.organizer.email} - ${event.summary} - ${event.status}`)
      if (event.status === 'cancelled') {
        removeCancelledEvent(member.email, event.id);
        return;
      }
      upsertEvent(event, member.email);
    });

    pageToken = resp.nextPageToken;

  } while (pageToken);
}

// ** UTILITY FUNCTIONS (EVENTS) ** //


function getGroupMembers() {
  var members   = [];
  var pageToken;
  // GROUP_EMAIL is a Google Group containing all members internal to the EWBGA Google Workspace
  // i.e. fundraising@, finance@, president@, etc.
  var resp = AdminDirectory.Members.list(GROUP_EMAIL, {
    pageToken:  pageToken,
    maxResults: 200
  });
  (resp.members || []).forEach(function(m) { members.push(m); });
  return members;
}

// Insert or update an event in the unified calendar using a deterministic
// ID derived from "userEmail:sourceEventId". This avoids the unreliable
// extendedProperty search and guarantees at-most-one unified event per source.
function upsertEvent(srcEvent, userEmail) {
  var ref     = userEmail + ':' + srcEvent.id;
  var id      = makeEventId(ref);
  var payload = buildPayload(srcEvent, userEmail, ref);
  payload.id  = id;

  if (unifiedEventExists(id)) {
    Calendar.Events.update(payload, UNIFIED_CAL_ID, id);
  } else {
    Calendar.Events.insert(payload, UNIFIED_CAL_ID);
  }
}

function removeCancelledEvent(userEmail, srcEventId) {
  var id = makeEventId(userEmail + ':' + srcEventId);
  try {
    // Remove events from the unified calendar
    Calendar.Events.remove(UNIFIED_CAL_ID, id);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
}

function unifiedEventExists(id) {
  try {
    Calendar.Events.get(UNIFIED_CAL_ID, id);
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

function isNotFound(e) {
  var msg = (e && e.message) ? e.message : '';
  return msg.indexOf('404') !== -1 || msg.indexOf('410') !== -1 ||
         msg.toLowerCase().indexOf('not found') !== -1 ||
         msg.toLowerCase().indexOf('resource has been deleted') !== -1;
}

// Calendar event IDs allow base32hex chars (a-v + 0-9); hex is a valid subset.
function makeEventId(ref) {
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, ref);
  var hex = '';
  for (var i = 0; i < digest.length; i++) {
    var b = digest[i] < 0 ? digest[i] + 256 : digest[i];
    hex += ('0' + b.toString(16)).slice(-2);
  }
  return hex;
}

function buildPayload(src, userEmail, ref) {
  var private_ = {};
  private_['sourceRef'] = ref;
  if (src.recurringEventId) {
    private_['parentRef'] = userEmail + ':' + src.recurringEventId;
  }
  return {
    summary:     src.summary || '(No title)',
    description: '[' + userEmail + ']', // Will not take src.description because it could contain sensitive info (i.e. Zoom meeting link can appear in it)
    start:       src.start,
    end:         src.end,
    location:    userEmail === 'operations@ewbgreateraustin.org' ? (src.location || '') : '', // Only include locations for public events, which are usually created by the Operations team
    status:      src.status,
    extendedProperties: { private: private_ }
  };
}


// ** DEBUG FUNCTIONS ** //


// Run once manually to install the daily trigger.
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'sync') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('sync').timeBased().everyDays(1).atHour(3).create();
  console.log('Daily trigger installed (runs ~3am).');
}

// Wipes all synced events from the unified calendar.
// Run this, then run sync() for a clean full re-sync.
function reset() {
  var pageToken;
  var toDelete = [];
  do {
    var resp = Calendar.Events.list(UNIFIED_CAL_ID, {
      pageToken:   pageToken,
      showDeleted: false // Can leave this as false, doesn't matter here if they were already deleted from the calendar
    });
    (resp.items || []).forEach(function(e) {
      var priv = e.extendedProperties && e.extendedProperties.private;
      if (priv && (priv['sourceRef'] || priv['srcICalUID'] || priv['ownerEmail'])) {
        toDelete.push(e.id);
      }
    });
    pageToken = resp.nextPageToken;
  } while (pageToken);

  toDelete.forEach(function(id) {
    try { 
      Calendar.Events.remove(UNIFIED_CAL_ID, id); 
    } catch (e) {
      console.error('Failed calendar reset: ' + e)
    }
  });

  console.log('Reset complete. Deleted ' + toDelete.length + ' events. Run sync next.');
}

// One-time cleanup: birthday sync moved to Trotter Bot (Slack) in v2.1.0.
// Deletes every birthday event this script ever created (sourceRef starting with
// 'birthday:', covering both the old per-person and the newer per-year IDs).
// Synced member events and manually created events are never touched.
// Run once from the Apps Script editor; safe to re-run (it just finds nothing).
function removeBirthdayEvents() {
  var pageToken;
  var toDelete = [];
  do {
    var resp = Calendar.Events.list(UNIFIED_CAL_ID, {
      pageToken:   pageToken,
      maxResults:  2500,
      showDeleted: false
    });
    (resp.items || []).forEach(function(e) {
      var priv = e.extendedProperties && e.extendedProperties.private;
      var ref  = priv && priv['sourceRef'];
      if (ref && ref.indexOf('birthday:') === 0) {
        toDelete.push({ id: e.id, label: (e.start && e.start.date) + ' ' + e.summary });
      }
    });
    pageToken = resp.nextPageToken;
  } while (pageToken);

  var failed = 0;
  toDelete.forEach(function(e) {
    try {
      Calendar.Events.remove(UNIFIED_CAL_ID, e.id);
      console.log('Deleted ' + e.label);
    } catch (err) {
      if (!isNotFound(err)) {
        failed++;
        console.error('Failed to delete ' + e.label + ': ' + err);
      }
    }
  });

  console.log('removeBirthdayEvents: deleted ' + (toDelete.length - failed) + ' of ' +
              toDelete.length + ' birthday events' + (failed ? ' (' + failed + ' failed; re-run to retry)' : '') + '.');
}
