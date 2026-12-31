// The trip's places on a map (#731): vendored Leaflet (loaded by trip.html)
// and OpenStreetMap tiles, as the travel page uses. One marker per segment
// place, start and end (#768), coloured by the segment's kind (the
// .trip-marker classes in styles.css). Each segment with both a start and an
// end point gets a dashed line from one to the other (routeLines); separate
// segments are never joined.
import { el } from '../../utils/dom.js';
import { SEGMENT_KINDS, dayLabel, placePoint, routeLines, segmentRowTitle, typeInfo } from './format.js';

const TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
const MAX_ZOOM = 13;

// The popup is built from DOM nodes, so a title is only ever text
function popupFor(title, segment, which) {
    const info = typeInfo(segment.kind);
    const date = segment[`${which}_date`];
    const time = segment[`${which}_time`];
    const box = el('div', { className: 'trip-map-popup' });
    box.append(el('strong', { textContent: title }));
    const when = date ? ` · ${which === 'start' ? info.start : info.end} ${dayLabel(date)}${time ? ` ${time}` : ''}` : '';
    box.append(el('span', { textContent: `${info.label}${when}` }));
    const name = segment[`${which}_place_name`];
    if (name) box.append(el('span', { textContent: name }));
    return box;
}

// A dot in the kind's colour, drawn by CSS (no inline style)
function markerIcon(kind) {
    return L.divIcon({ className: `trip-marker is-${SEGMENT_KINDS.includes(kind) ? kind : 'other'}`, iconSize: [16, 16] });
}

// Each placed side of each segment: { title, segment, which, at }
function placesOf(bookings) {
    const places = [];
    for (const booking of bookings) {
        for (const segment of booking.segments ?? []) {
            const title = segmentRowTitle(booking, segment);
            for (const which of ['start', 'end']) {
                const at = placePoint(segment, which);
                if (at) places.push({ title, segment, which, at });
            }
        }
    }
    return places;
}

// Returns { show(bookings) }. The container is hidden while no segment has a place.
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
        const placed = placesOf(bookings);
        container.hidden = !placed.length;
        const key = JSON.stringify(placed.map(p => [p.segment.id, p.which, p.title, p.segment.kind,
            p.segment[`${p.which}_date`], p.segment[`${p.which}_time`], p.segment[`${p.which}_place_name`], p.at]));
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
        for (const line of routeLines(bookings)) L.polyline(line, { weight: 2, dashArray: '6 6' }).addTo(layer);
        for (const { title, segment, which, at } of placed) {
            L.marker(at, { icon: markerIcon(segment.kind), title, alt: title })
                .bindPopup(popupFor(title, segment, which)).addTo(layer);
        }
        map.invalidateSize();
        map.fitBounds(placed.map(p => p.at), { padding: [30, 30], maxZoom: MAX_ZOOM });
    }

    return { show };
}
