/**
 * QuickAds GTM Automation — Apps Script
 *
 * Stack: Google Sheets (master DB) + Closely (LinkedIn webhook)
 *        + ReachInbox (Email webhook) + Claude API + Slack
 *
 * DEPLOYMENT
 * ──────────
 * 1. Open the target Google Sheet → Extensions → Apps Script.
 * 2. Paste this file as Code.gs. Save.
 * 3. Run `setup()` once → creates all tabs with headers.
 * 4. Run `installProperties()` once after editing the values in that
 *    function to store Anthropic key + Slack webhooks + shared secret.
 * 5. Run `installTriggers()` once → installs 6 PM EOD time trigger
 *    and the onEdit trigger for hot alerts.
 * 6. Deploy → New deployment → Web app
 *      Execute as: Me
 *      Who has access: Anyone
 *    Copy the /exec URL.
 * 7. Give Closely + ReachInbox this URL with `?token=<SHARED_SECRET>&source=closely`
 *    (or `source=reach`) appended.
 *
 * TABS CREATED
 * ────────────
 *  Daily_Activity  — auto-updated counters per day
 *  Events_Raw      — immutable audit log of every webhook payload
 *  Replies         — every reply + Claude sentiment
 *  Calls_Log       — BDR manual entry: date, BDR, dials, connected, notes
 *  Meetings_Log    — BDR manual entry: date, BDR, channel, lead, company, notes
 *  Segments        — campaign metadata (manual)
 *  Errors          — Apps Script failures
 */

// ═════════════════════════════════════════════════════════════════════
// CONFIG — run installProperties() once with real values before deploy
// ═════════════════════════════════════════════════════════════════════

const CONFIG = {
  MODEL: 'claude-opus-4-7',
  TIMEZONE: 'Asia/Kolkata',       // change to your TZ
  EOD_HOUR: 18,                   // 6 PM local
  ANTHROPIC_VERSION: '2023-06-01',
};

const TABS = {
  DAILY: 'Daily_Activity',
  EVENTS: 'Events_Raw',
  REPLIES: 'Replies',
  CALLS: 'Calls_Log',
  MEETINGS: 'Meetings_Log',
  SEGMENTS: 'Segments',
  ERRORS: 'Errors',
};

// Column schema for Daily_Activity (DO NOT reorder — Apps Script writes by index)
const DAILY_COLS = [
  'Date',
  'LI_Sent', 'LI_Accepted', 'LI_Messages', 'LI_Replies', 'LI_MQL',
  'Em_Sent', 'Em_Opened', 'Em_Replies', 'Em_Positive', 'Em_Bounced', 'Em_Opps',
  'Calls_Dialed', 'Calls_Connected',
  'Mtg_LI', 'Mtg_Email', 'Mtg_Call',
];

// ═════════════════════════════════════════════════════════════════════
// WEBHOOK ENTRY — Closely + ReachInbox both POST here
// ═════════════════════════════════════════════════════════════════════

function doPost(e) {
  try {
    const params = e.parameter || {};
    const secret = PropertiesService.getScriptProperties().getProperty('SHARED_SECRET');
    if (params.token !== secret) {
      return _json({ error: 'unauthorized' }, 401);
    }

    const source = (params.source || '').toLowerCase();
    const payload = JSON.parse(e.postData.contents);

    // Audit log first — if anything below throws, we still have the raw payload
    _appendEventRaw(source, payload);

    if (source === 'closely') {
      _handleClosely(payload);
    } else if (source === 'reach') {
      _handleReach(payload);
    } else {
      throw new Error('unknown source: ' + source);
    }

    return _json({ ok: true });
  } catch (err) {
    _logError('doPost', err, e);
    return _json({ error: String(err) }, 500);
  }
}

// ═════════════════════════════════════════════════════════════════════
// CLOSELY EVENT ROUTING
// ═════════════════════════════════════════════════════════════════════

function _handleClosely(payload) {
  const eventType = payload.event || payload.type;
  const today = _today();

  switch (eventType) {
    case 'connection_sent':
      _incrementDaily(today, 'LI_Sent');
      break;
    case 'connection_accepted':
      _incrementDaily(today, 'LI_Accepted');
      break;
    case 'message_sent':
      _incrementDaily(today, 'LI_Messages');
      break;
    case 'reply_received': {
      _incrementDaily(today, 'LI_Replies');
      const sentiment = classifyReplyWithClaude(payload.message_text || '');
      _appendReply('LinkedIn', payload.lead_name, payload.message_text, sentiment);
      if (sentiment === 'positive') {
        _incrementDaily(today, 'LI_MQL');
        _sendHotAlert('LinkedIn reply (positive)',
          `${payload.lead_name || 'Unknown'}: ${_truncate(payload.message_text, 200)}`);
      }
      break;
    }
    case 'meeting_booked':
      _incrementDaily(today, 'Mtg_LI');
      _sendHotAlert('Meeting booked (LinkedIn)',
        `${payload.lead_name || 'Unknown'} @ ${payload.company || ''}`);
      break;
    default:
      // ignore unknown event types — they're still in Events_Raw
  }
}

// ═════════════════════════════════════════════════════════════════════
// REACHINBOX EVENT ROUTING
// ═════════════════════════════════════════════════════════════════════

function _handleReach(payload) {
  const eventType = payload.event || payload.type;
  const today = _today();

  switch (eventType) {
    case 'email_sent':
      _incrementDaily(today, 'Em_Sent');
      break;
    case 'email_opened':
      _incrementDaily(today, 'Em_Opened');
      break;
    case 'email_replied': {
      _incrementDaily(today, 'Em_Replies');
      const sentiment = classifyReplyWithClaude(payload.reply_text || '');
      _appendReply('Email', payload.lead_email, payload.reply_text, sentiment);
      if (sentiment === 'positive') {
        _incrementDaily(today, 'Em_Positive');
        _sendHotAlert('Email reply (positive)',
          `${payload.lead_email || 'Unknown'}: ${_truncate(payload.reply_text, 200)}`);
      }
      break;
    }
    case 'email_bounced':
      _incrementDaily(today, 'Em_Bounced');
      break;
    default:
      // ignore
  }
}

// ═════════════════════════════════════════════════════════════════════
// CLAUDE — reply sentiment classifier
// ═════════════════════════════════════════════════════════════════════

/**
 * Classifies a reply as one of: positive | neutral | negative | out_of_office.
 * Uses Claude Opus 4.7 with adaptive thinking + structured JSON output.
 * Returns 'neutral' on any error (fail-safe — don't drop the event).
 */
function classifyReplyWithClaude(messageText) {
  if (!messageText || messageText.length < 3) return 'neutral';

  const apiKey = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!apiKey) {
    _logError('classifyReplyWithClaude', new Error('ANTHROPIC_API_KEY not set'), null);
    return 'neutral';
  }

  const systemPrompt =
    'You classify B2B sales email/LinkedIn replies into exactly one category: ' +
    'positive (interested, wants to talk, asks for info), ' +
    'neutral (acknowledgment without commitment, asks to follow up later), ' +
    'negative (not interested, unsubscribe, angry), ' +
    'out_of_office (auto-reply, on vacation, left company). ' +
    'Respond with JSON only: {"category":"..."}';

  const body = {
    model: CONFIG.MODEL,
    max_tokens: 200,
    thinking: { type: 'adaptive' },
    system: systemPrompt,
    messages: [{ role: 'user', content: 'Reply text:\n"""\n' + messageText + '\n"""' }],
    output_config: {
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            category: {
              type: 'string',
              enum: ['positive', 'neutral', 'negative', 'out_of_office'],
            },
          },
          required: ['category'],
          additionalProperties: false,
        },
      },
    },
  };

  try {
    const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post',
      contentType: 'application/json',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': CONFIG.ANTHROPIC_VERSION,
      },
      payload: JSON.stringify(body),
      muteHttpExceptions: true,
    });

    if (res.getResponseCode() !== 200) {
      throw new Error('Claude ' + res.getResponseCode() + ': ' + res.getContentText());
    }

    const data = JSON.parse(res.getContentText());
    const textBlock = (data.content || []).find(b => b.type === 'text');
    if (!textBlock) throw new Error('no text block in response');

    const parsed = JSON.parse(textBlock.text);
    return parsed.category || 'neutral';
  } catch (err) {
    _logError('classifyReplyWithClaude', err, { messageText: _truncate(messageText, 200) });
    return 'neutral';
  }
}

// ═════════════════════════════════════════════════════════════════════
// EOD SUMMARY — time trigger fires at 6 PM local
// ═════════════════════════════════════════════════════════════════════

function sendEODUpdate() {
  try {
    const today = _today();
    const row = _getDailyRow(today) || _emptyDailyRow(today);

    // Calls + Meetings come from their own tabs (manual entry)
    const calls = _sumCallsForDate(today);
    const meetings = _countMeetingsForDate(today);

    const n = name => row[DAILY_COLS.indexOf(name)] || 0;

    const emSent = n('Em_Sent');
    const emOpened = n('Em_Opened');
    const emReplies = n('Em_Replies');
    const emPositive = n('Em_Positive');
    const emBounced = n('Em_Bounced');

    const openRate = emSent ? (emOpened / emSent * 100).toFixed(2) : '0.00';
    const replyRate = emSent ? (emReplies / emSent * 100).toFixed(2) : '0.00';
    const positivePct = emReplies ? Math.round(emPositive / emReplies * 100) : 0;
    const bounceRate = emSent ? (emBounced / emSent * 100).toFixed(2) : '0.00';

    const dateStr = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'd MMMM yyyy');

    const text = [
      `*EOD Update — ${dateStr}*`,
      '',
      '*LinkedIn*',
      `├ Connections Sent: ${n('LI_Sent')}`,
      `├ Accepted: ${n('LI_Accepted')}`,
      `├ Messages Sent: ${n('LI_Messages')}`,
      `├ Replies: ${n('LI_Replies')}`,
      `└ MQLs: ${n('LI_MQL')}`,
      '',
      '*Email*',
      `├ Leads Contacted: ${emSent}`,
      `├ Open Rate: ${openRate}% (${emOpened} Total)`,
      `├ Reply Rate: ${replyRate}% (${emReplies} Total | ${positivePct}% Positive)`,
      `├ Bounce Rate: ${bounceRate}% (${emBounced} Total)`,
      `└ Opportunities: ${n('Em_Opps')}`,
      '',
      '*Calls*',
      `├ Total Dials: ${calls.dials}`,
      `└ Connected: ${calls.connected}`,
      '',
      '*Meetings Booked*',
      `├ LinkedIn/Meta: ${meetings.linkedin}`,
      `├ Email: ${meetings.email}`,
      `└ Cold Call: ${meetings.call}`,
    ].join('\n');

    _postSlack(text);
  } catch (err) {
    _logError('sendEODUpdate', err, null);
  }
}

// ═════════════════════════════════════════════════════════════════════
// HOT ALERT — instant Slack post (same channel as EOD)
// ═════════════════════════════════════════════════════════════════════

function _sendHotAlert(title, details) {
  _postSlack(`:fire: *${title}*\n${details}`);
}

/**
 * All Slack messages (EOD, hot alerts, errors) go to the single
 * SLACK_WEBHOOK — the private sales group.
 */
function _postSlack(text) {
  const url = PropertiesService.getScriptProperties().getProperty('SLACK_WEBHOOK');
  if (!url) return;
  UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ text: text }),
    muteHttpExceptions: true,
  });
}

// ═════════════════════════════════════════════════════════════════════
// SHEET WRITERS
// ═════════════════════════════════════════════════════════════════════

function _getSheet(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(name);
  if (!sheet) throw new Error('Missing tab: ' + name + ' — run setup() first');
  return sheet;
}

function _today() {
  return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
}

function _emptyDailyRow(date) {
  const row = new Array(DAILY_COLS.length).fill(0);
  row[0] = date;
  return row;
}

function _getDailyRow(date) {
  const sheet = _getSheet(TABS.DAILY);
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (_formatCellDate(data[i][0]) === date) return data[i];
  }
  return null;
}

function _formatCellDate(cell) {
  if (cell instanceof Date) {
    return Utilities.formatDate(cell, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  }
  return String(cell);
}

function _incrementDaily(date, colName) {
  const sheet = _getSheet(TABS.DAILY);
  const colIdx = DAILY_COLS.indexOf(colName);
  if (colIdx < 0) throw new Error('Unknown column: ' + colName);

  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    const data = sheet.getDataRange().getValues();
    let rowIdx = -1;
    for (let i = 1; i < data.length; i++) {
      if (_formatCellDate(data[i][0]) === date) { rowIdx = i; break; }
    }
    if (rowIdx < 0) {
      const newRow = _emptyDailyRow(date);
      newRow[colIdx] = 1;
      sheet.appendRow(newRow);
    } else {
      const cell = sheet.getRange(rowIdx + 1, colIdx + 1);
      cell.setValue((Number(cell.getValue()) || 0) + 1);
    }
  } finally {
    lock.releaseLock();
  }
}

function _appendEventRaw(source, payload) {
  _getSheet(TABS.EVENTS).appendRow([
    new Date(),
    source,
    payload.event || payload.type || '',
    payload.lead_email || '',
    payload.lead_linkedin || '',
    payload.company_domain || payload.company || '',
    JSON.stringify(payload),
  ]);
}

function _appendReply(source, lead, message, sentiment) {
  _getSheet(TABS.REPLIES).appendRow([
    new Date(), source, lead || '', _truncate(message, 2000), sentiment, '',
  ]);
}

function _sumCallsForDate(date) {
  const sheet = _getSheet(TABS.CALLS);
  const data = sheet.getDataRange().getValues();
  let dials = 0, connected = 0;
  for (let i = 1; i < data.length; i++) {
    if (_formatCellDate(data[i][0]) === date) {
      dials += Number(data[i][2]) || 0;
      connected += Number(data[i][3]) || 0;
    }
  }
  return { dials: dials, connected: connected };
}

function _countMeetingsForDate(date) {
  const sheet = _getSheet(TABS.MEETINGS);
  const data = sheet.getDataRange().getValues();
  const out = { linkedin: 0, email: 0, call: 0 };
  for (let i = 1; i < data.length; i++) {
    if (_formatCellDate(data[i][0]) !== date) continue;
    const ch = String(data[i][2] || '').toLowerCase();
    if (ch.indexOf('linkedin') >= 0 || ch.indexOf('meta') >= 0) out.linkedin++;
    else if (ch.indexOf('email') >= 0) out.email++;
    else if (ch.indexOf('call') >= 0) out.call++;
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════
// ONEDIT — fires hot alert when BDR logs a meeting manually
// ═════════════════════════════════════════════════════════════════════

function onEditTrigger(e) {
  try {
    if (!e || !e.range) return;
    const sheet = e.range.getSheet();
    if (sheet.getName() !== TABS.MEETINGS) return;
    if (e.range.getRow() === 1) return;           // header row

    const row = sheet.getRange(e.range.getRow(), 1, 1, 6).getValues()[0];
    const [date, bdr, channel, lead, company] = row;
    if (!date || !channel) return;                 // still being entered

    _sendHotAlert(
      'Meeting booked (' + channel + ')',
      `${lead || 'Unknown'} @ ${company || ''} — by ${bdr || '?'}`
    );
  } catch (err) {
    _logError('onEditTrigger', err, null);
  }
}

// ═════════════════════════════════════════════════════════════════════
// ERROR HANDLING
// ═════════════════════════════════════════════════════════════════════

function _logError(fn, err, payload) {
  try {
    _getSheet(TABS.ERRORS).appendRow([
      new Date(), fn, String(err && err.stack || err),
      payload ? JSON.stringify(payload).slice(0, 5000) : '',
    ]);
  } catch (_) { /* swallow — can't log the error-logger error */ }

  try {
    _postSlack(`:x: *${fn}* failed\n\`\`\`${String(err).slice(0, 500)}\`\`\``);
  } catch (_) { /* ditto */ }
}

// ═════════════════════════════════════════════════════════════════════
// UTILITIES
// ═════════════════════════════════════════════════════════════════════

function _truncate(s, n) {
  if (!s) return '';
  s = String(s);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function _json(obj, code) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ═════════════════════════════════════════════════════════════════════
// ONE-TIME SETUP — run these manually from the editor
// ═════════════════════════════════════════════════════════════════════

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  _ensureTab(ss, TABS.DAILY, DAILY_COLS);
  _ensureTab(ss, TABS.EVENTS,
    ['Timestamp', 'Source', 'Event_Type', 'Lead_Email', 'Lead_LinkedIn', 'Company_Domain', 'Raw_JSON']);
  _ensureTab(ss, TABS.REPLIES,
    ['Timestamp', 'Source', 'Lead', 'Message', 'Sentiment', 'BDR_Notes']);
  _ensureTab(ss, TABS.CALLS,
    ['Date', 'BDR', 'Dials', 'Connected', 'Notes']);
  _ensureTab(ss, TABS.MEETINGS,
    ['Date', 'BDR', 'Channel', 'Lead', 'Company', 'Notes']);
  _ensureTab(ss, TABS.SEGMENTS,
    ['Segment_Name', 'BDR', 'Size', 'Status', 'Closely_Campaign_ID', 'Reach_Campaign_ID']);
  _ensureTab(ss, TABS.ERRORS,
    ['Timestamp', 'Function', 'Error', 'Payload']);
  SpreadsheetApp.getUi().alert('Setup complete — all 7 tabs ready.');
}

function _ensureTab(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
}

/**
 * EDIT THE VALUES BELOW, then run once from the Apps Script editor.
 * Secrets are stored in Script Properties — never in source.
 */
function installProperties() {
  const props = PropertiesService.getScriptProperties();
  props.setProperties({
    ANTHROPIC_API_KEY: 'sk-ant-REPLACE_ME',
    SHARED_SECRET: 'REPLACE_WITH_RANDOM_STRING',
    // Single webhook for the private sales Slack group —
    // EOD summary, hot alerts, and errors all post here.
    SLACK_WEBHOOK: 'https://hooks.slack.com/services/REPLACE/ME/SALES',
  });
  SpreadsheetApp.getUi().alert('Properties stored. Delete the literal values from installProperties() now so they don\'t sit in source.');
}

function installTriggers() {
  // Clear existing triggers we own
  ScriptApp.getProjectTriggers().forEach(t => {
    const fn = t.getHandlerFunction();
    if (fn === 'sendEODUpdate' || fn === 'onEditTrigger') ScriptApp.deleteTrigger(t);
  });

  // Daily 6 PM EOD
  ScriptApp.newTrigger('sendEODUpdate')
    .timeBased()
    .atHour(CONFIG.EOD_HOUR)
    .everyDays(1)
    .inTimezone(CONFIG.TIMEZONE)
    .create();

  // onEdit for hot alerts when BDR logs meetings
  ScriptApp.newTrigger('onEditTrigger')
    .forSpreadsheet(SpreadsheetApp.getActiveSpreadsheet())
    .onEdit()
    .create();

  SpreadsheetApp.getUi().alert('Triggers installed: sendEODUpdate @ ' + CONFIG.EOD_HOUR + ':00 ' + CONFIG.TIMEZONE + ' + onEditTrigger.');
}

// Manual test helpers — run from editor to verify wiring
function testEODNow()      { sendEODUpdate(); }
function testHotAlert()    { _sendHotAlert('Test alert', 'If you see this in the sales channel, Slack is wired.'); }
function testClaude()      { Logger.log(classifyReplyWithClaude('Yes, would love to chat next week!')); }
