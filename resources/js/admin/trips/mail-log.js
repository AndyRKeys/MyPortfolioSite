// Forwarded emails on the Trips page (#731; #763 pulled into #764): Check now,
// the last 30 days of forwarded emails, and Read again on any of them. Read
// again keeps the email's old draft and adds another. Each row with an
// Outlook link has Open email ↗ (#767 pulled into #764), in a new tab. Text only: every value
// goes in through el()/textContent.
import { el } from '../../utils/dom.js';
import { tripsApi, showError } from './api.js';
import { MAIL_WAIT_TEXT, mailBookingsText, mailCheckText, mailOutcome, mailReasonText, mailReceivedText, outlookLink } from './format.js';
import { tripUrl } from './list.js';

const byId = id => document.getElementById(id);

const SLOW = 'The check is taking a while. It carries on; look at this list again in a minute.';

// onChecked: reloads the drafts and trips after a check could have added drafts
export function initMailLog({ onChecked } = {}) {
    const section = byId('trip-mail');
    const checkButton = byId('trip-mail-check');
    const status = byId('trip-mail-status');
    const alertBox = byId('trip-mail-alert');
    const list = byId('trip-mail-log');
    let loaded = false;

    function clearMessages() {
        status.textContent = '';
        alertBox.textContent = '';
    }

    // 409 says why ("A check is already running"); a proxy timeout means the run goes on.
    // nginx waits up to 900 s on /api/trips/mail/ (#776), so a 502/504 is now rare
    function showMailError(err) {
        if (err.status === 502 || err.status === 504) {
            alertBox.textContent = SLOW;
            return;
        }
        showError(alertBox, err, 'email');
    }

    async function afterRun() {
        await Promise.all([onChecked?.(), loadLog()]);
    }

    // ── One row

    function describe(row) {
        const what = el('p', { className: 'trip-mail-what' });
        if (row.booking) {
            const title = row.booking.trip_id
                ? el('a', { href: tripUrl(row.booking.trip_id), textContent: row.booking.title })
                : el('span', { textContent: row.booking.title });
            what.append(title);
            if (!row.booking.trip_id) what.append(el('span', { className: 'trip-mail-note', textContent: ' · Unfiled draft' }));
            // One email, several bookings (#768): booking is the first saved, booking_count how many
            const count = mailBookingsText(row.booking_count);
            if (count) what.append(el('span', { className: 'trip-mail-note trip-mail-count', textContent: ` · ${count}` }));
        } else if (row.outcome === 'rejected') {
            const reason = mailReasonText(row.reason);
            what.textContent = `From ${row.sender_masked || 'an unknown sender'}${reason ? `: ${reason}` : ''}`;
        } else if (row.outcome === 'requeued') {
            what.textContent = 'Read again on the next check';
        } else {
            what.textContent = 'Removed';
        }
        return what;
    }

    function buildRow(row) {
        const item = el('li', { className: 'trip-mail-row', 'data-log-id': row.id });
        const when = mailReceivedText(row.received_at || row.created_at);
        const outcome = mailOutcome(row.outcome);
        const head = el('div', { className: 'trip-mail-head' });
        head.append(
            el('time', { className: 'trip-mail-when', datetime: row.received_at || row.created_at, textContent: when }),
            el('span', { className: `activity-badge activity-${outcome.tone}`, textContent: outcome.label }),
        );
        item.append(head, describe(row));
        // The original email in Outlook on the web, only when the link is Outlook's own (checked again here)
        const href = outlookLink(row.web_link);
        if (href) {
            const openLink = el('a', { className: 'trip-mail-open', target: '_blank', rel: 'noopener noreferrer', textContent: 'Open email ↗' });
            openLink.href = href;
            openLink.setAttribute('aria-label', `Open email in Outlook (new tab): the email received ${when}`);
            item.append(openLink);
        }
        if (row.outcome === 'requeued') {
            item.append(el('span', { className: 'trip-mail-queued', textContent: 'Queued' }));
        } else {
            const again = el('button', { type: 'button', className: 'btn-small trip-mail-reread', textContent: 'Read again' });
            again.setAttribute('aria-label', `Read again: the email received ${when}`);
            again.addEventListener('click', () => readAgain(row, again));
            item.append(again);
        }
        return item;
    }

    // ── Loading and the buttons

    async function loadLog() {
        try {
            const { log } = await tripsApi('GET', '/mail/log');
            loaded = true;
            list.replaceChildren(...(log.length
                ? log.map(buildRow)
                : [el('li', { className: 'task-empty', textContent: 'No forwarded emails in the last 30 days.' })]));
        } catch (err) {
            showError(alertBox, err, 'email');
        }
    }

    async function checkNow() {
        clearMessages();
        checkButton.disabled = true;
        status.textContent = MAIL_WAIT_TEXT;
        try {
            status.textContent = mailCheckText(await tripsApi('POST', '/mail/check-now'));
        } catch (err) {
            status.textContent = '';
            showMailError(err);
        } finally {
            checkButton.disabled = false;
        }
        await afterRun();
    }

    async function readAgain(row, button) {
        const question = row.booking
            ? 'Read this email again? A new draft is added; the existing one stays.'
            : 'Read this email again?';
        if (!confirm(question)) return;
        clearMessages();
        button.disabled = true;
        status.textContent = MAIL_WAIT_TEXT;
        try {
            const r = await tripsApi('POST', `/mail/log/${encodeURIComponent(row.id)}/reread`);
            status.textContent = r.result
                ? `Queued to read again. ${mailCheckText(r)}`
                : 'Queued to read again: a check is running, so it is read on the next one.';
        } catch (err) {
            button.disabled = false;
            status.textContent = '';
            showMailError(err);
        }
        await afterRun();
    }

    checkButton.addEventListener('click', checkNow);
    // Collapsed by default: the log loads the first time it is opened
    section.addEventListener('toggle', () => { if (section.open && !loaded) loadLog(); });
}
