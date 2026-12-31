// The trip's places on a map (#731): vendored Leaflet (loaded by trip.html)
// and OpenStreetMap tiles, as the travel page uses. One marker per booking
// with a place, at its start (or its end if only that has a point); a booking
// with both gets a dashed line from start to end.
import { el } from '../../utils/dom.js';
import { localTime, placePoint, typeInfo } from './format.js';

const TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
const MAX_ZOOM = 13;

// The popup is built from DOM nodes, so a title is only ever text
function popupFor(booking) {
    const box = el('div', { className: 'trip-map-popup' });
    box.append(el('strong', { textContent: booking.title }));
    box.append(el('span', { textContent: ` ${typeInfo(booking.type).label} · ${localTime(booking.start_local)}` }));
    return box;
}

// Returns { show(bookings) }. The container is hidden while no booking has a place.
export function createTripMap(container) {
    if (!window.L) {
        container.hidden = true;
        console.warn('[trips] Leaflet did not load — the map is hidden');
        return { show() {} };
    }
    let map = null;
    let layer = null;
    let shownKey = '';   // what is drawn now: redrawing the same places would undo a pan or zoom

    function show(bookings) {
        const placed = bookings
            .map(booking => ({ booking, start: placePoint(booking, 'start'), end: placePoint(booking, 'end') }))
            .filter(p => p.start || p.end);
        container.hidden = !placed.length;
        const key = JSON.stringify(placed.map(p => [p.booking.id, p.booking.title, p.booking.start_local, p.start, p.end]));
        if (!placed.length) { shownKey = ''; return; }
        if (key === shownKey) return;
        shownKey = key;
        if (!map) {
            map = L.map(container, { scrollWheelZoom: false });
            L.tileLayer(TILE_URL, {
                maxZoom: 18,
                attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
            }).addTo(map);
            layer = L.layerGroup().addTo(map);
        }
        layer.clearLayers();
        const bounds = [];
        for (const { booking, start, end } of placed) {
            const at = start || end;
            L.marker(at, { title: booking.title, alt: booking.title }).bindPopup(popupFor(booking)).addTo(layer);
            bounds.push(at);
            if (start && end) {
                L.polyline([start, end], { weight: 2, dashArray: '6 6' }).addTo(layer);
                bounds.push(end);
            }
        }
        map.invalidateSize();
        map.fitBounds(bounds, { padding: [30, 30], maxZoom: MAX_ZOOM });
    }

    return { show };
}
