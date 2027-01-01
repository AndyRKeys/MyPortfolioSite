// ── Trips email reading card on Settings (#772)
// GET / PUT / DELETE /api/trips/mail/settings: the local model that reads
// forwarded booking emails (model, thinking, timeout, context window). Each
// field shows whether it is saved here or comes from the server's .env; Save
// sends only the fields that changed, Reset to .env defaults clears them all.
// The model list is what the host's Ollama reports; while Ollama is down the
// current model is kept and can't be changed. Every value is set as text.
import { authFetch } from './auth.js';
import { createMessenger } from '../utils/messenger.js';

const setMessage = createMessenger('trips-model-message');
const API = '/trips/mail/settings';
const CTX_CHOICES = [4096, 8192, 12288, 16384, 24576, 32768];
const CONTROLS = ['trips-model-model', 'trips-model-think', 'trips-model-timeout', 'trips-model-ctx', 'trips-model-save-btn', 'trips-model-reset-btn'];
const FIELD_NAMES = { model: 'model', think: 'thinking', timeout_ms: 'timeout', ctx: 'context window' };

let view = null;   // the last GET/PUT/DELETE answer

const byId = (id) => document.getElementById(id);

function setDisabled(disabled) {
    for (const id of CONTROLS) byId(id).disabled = disabled;
    // the model can't be checked (so can't change) while Ollama isn't answering
    if (!disabled && view && !Array.isArray(view.models)) byId('trips-model-model').disabled = true;
}

function option(value, text) {
    const o = document.createElement('option');
    o.value = String(value);
    o.textContent = text;
    return o;
}

const shown = {
    model: (v) => String(v),
    think: (v) => (v ? 'on' : 'off'),
    timeout_ms: (v) => `${Math.round(Number(v) / 1000)} s`,
    ctx: (v) => String(v),
};

// "From .env" or "Saved here (.env: …)" for one field
function sourceText(field) {
    if (view.source?.[field] !== 'saved') return 'From .env.';
    return `Saved here (.env: ${shown[field](view.defaults?.[field])}).`;
}

function fillModels() {
    const select = byId('trips-model-model');
    const listed = Array.isArray(view.models) ? view.models : [];
    const options = listed.map((m) => option(m, m));
    if (!listed.includes(view.model)) {
        const note = Array.isArray(view.models) ? 'not listed by Ollama' : 'current';
        options.unshift(option(view.model, `${view.model} (${note})`));
    }
    select.replaceChildren(...options);
    select.value = String(view.model);
}

function fillCtx() {
    const values = [...new Set([...CTX_CHOICES, view.ctx, view.defaults?.ctx].filter(Number.isInteger))].sort((a, b) => a - b);
    byId('trips-model-ctx').replaceChildren(...values.map((v) => option(v, String(v))));
    byId('trips-model-ctx').value = String(view.ctx);
}

// Fill the card from a GET, PUT or DELETE answer
export function renderTripsModel(data) {
    view = data;
    fillModels();
    fillCtx();
    byId('trips-model-think').checked = view.think === true;
    const timeout = byId('trips-model-timeout');
    timeout.min = String(Math.ceil((view.bounds?.timeout_ms?.min ?? 10000) / 1000));
    timeout.max = String(Math.floor((view.bounds?.timeout_ms?.max ?? 600000) / 1000));
    timeout.value = String(Math.round(view.timeout_ms / 1000));

    const down = Array.isArray(view.models)
        ? ''
        : " Ollama isn't answering, so the list of models can't be loaded and the model can't be changed now.";
    byId('trips-model-model-hint').textContent = `${sourceText('model')}${down}`;
    byId('trips-model-think-hint').textContent = `${sourceText('think')} Slower, sometimes more accurate; give it a longer timeout.`;
    byId('trips-model-timeout-hint').textContent = `${sourceText('timeout_ms')} ${timeout.min} to ${timeout.max} seconds.`;
    byId('trips-model-ctx-hint').textContent = `${sourceText('ctx')} How much of an email and its PDFs the model reads at once. Day questions always use 4096.`;
}

// The fields whose box differs from what is in force, in the API's names; or { error }
function changedFields() {
    const out = {};
    const model = byId('trips-model-model').value;
    if (model && model !== view.model) out.model = model;
    const think = byId('trips-model-think').checked;
    if (think !== view.think) out.think = think;
    const secs = Number(byId('trips-model-timeout').value);
    const min = Number(byId('trips-model-timeout').min);
    const max = Number(byId('trips-model-timeout').max);
    if (!Number.isInteger(secs) || secs < min || secs > max) return { error: `Timeout: a whole number of seconds from ${min} to ${max}.` };
    // compared in seconds, as shown: a .env value like 45500 ms isn't sent back unless the box changed
    if (secs !== Math.round(view.timeout_ms / 1000)) out.timeout_ms = secs * 1000;
    const ctx = Number(byId('trips-model-ctx').value);
    if (ctx !== view.ctx) out.ctx = ctx;
    return { fields: out };
}

async function send(method, body) {
    const res = await authFetch(API, { method, ...(body && { body: JSON.stringify(body) }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

async function loadTripsModel() {
    try {
        renderTripsModel(await send('GET'));
        setDisabled(false);
    } catch (err) {
        byId('trips-model-model-hint').textContent = '';
        setMessage(`Could not load the trips email reading settings: ${err.message || 'request failed'}`, true);
    }
}

async function saveTripsModel(event) {
    event.preventDefault();
    if (!view) return;
    const { fields, error } = changedFields();
    if (error) {
        setMessage(error, true);
        return;
    }
    const names = Object.keys(fields);
    if (!names.length) {
        setMessage('Nothing changed.', false, true);
        return;
    }
    setDisabled(true);
    setMessage('Saving…', false, true);
    try {
        renderTripsModel(await send('PUT', fields));
        setMessage(`Saved: ${names.map((n) => FIELD_NAMES[n]).join(', ')}. Used from the next mail check.`);
    } catch (err) {
        setMessage(err.message || 'Could not save the trips email reading settings.', true);
    } finally {
        setDisabled(false);
    }
}

async function resetTripsModel() {
    setDisabled(true);
    setMessage('Resetting…', false, true);
    try {
        renderTripsModel(await send('DELETE'));
        setMessage('Reset: every setting now comes from .env.');
    } catch (err) {
        setMessage(err.message || 'Could not reset the trips email reading settings.', true);
    } finally {
        setDisabled(false);
    }
}

export function initTripsModelSettings() {
    const form = byId('trips-model-form');
    if (!form) return;
    form.addEventListener('submit', saveTripsModel);
    byId('trips-model-reset-btn').addEventListener('click', resetTripsModel);
    loadTripsModel();
}
