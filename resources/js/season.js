// ── Christmas theme on the public pages (#664)
// Loaded in the <head> of every public page (never admin), so the page is
// marked before it paints: <html data-season="christmas"> from 1 to 31
// December by the visitor's own date. styles.css does the look; this script
// adds the ❄ snow toggle beside the dark mode button and runs the snow.
// ?christmas=1 / ?christmas=0 force it on or off (testing, E2E).
(function () {
    var SNOW_KEY = 'snow';

    // ── The rule
    function isChristmas(date, search) {
        var forced = new URLSearchParams(search || '').get('christmas');
        if (forced === '1') return true;
        if (forced === '0') return false;
        return date.getMonth() === 11;
    }

    // localStorage can throw (blocked storage, some private modes): the theme
    // still works, the choice just isn't remembered
    function readSnowOff() {
        try { return localStorage.getItem(SNOW_KEY) === 'off'; } catch (e) { return false; }
    }
    function saveSnowOff(off) {
        try {
            if (off) localStorage.setItem(SNOW_KEY, 'off');
            else localStorage.removeItem(SNOW_KEY);
        } catch (e) { /* not remembered */ }
    }

    var root = document.documentElement;
    var active = isChristmas(new Date(), window.location.search);
    window.akSeason = { isChristmas: isChristmas, active: active };
    if (!active) return;

    root.setAttribute('data-season', 'christmas');
    if (readSnowOff()) root.classList.add('snow-off');

    var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // ── Snow: one fixed canvas, paused while the tab is hidden
    var canvas = null;
    var ctx = null;
    var flakes = [];
    var frame = 0;

    function makeFlake(width, height, anywhere) {
        return {
            x: Math.random() * width,
            y: anywhere ? Math.random() * height : -5,
            r: 1.5 + Math.random() * 2.5,
            speed: 0.4 + Math.random() * 1.1,
            drift: Math.random() * Math.PI * 2,
            sway: 0.3 + Math.random() * 0.6,
        };
    }

    function resize() {
        if (!canvas) return;
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
        var want = Math.min(90, Math.round(canvas.width / 12));
        while (flakes.length < want) flakes.push(makeFlake(canvas.width, canvas.height, true));
        flakes.length = want;
    }

    function draw() {
        var w = canvas.width;
        var h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.18)'; // faint edge so flakes show on light pages
        ctx.lineWidth = 0.6;
        for (var i = 0; i < flakes.length; i++) {
            var f = flakes[i];
            f.y += f.speed;
            f.drift += 0.01;
            f.x += Math.sin(f.drift) * f.sway;
            if (f.y > h + 5) flakes[i] = makeFlake(w, h, false);
            else if (f.x > w + 5) f.x = -5;
            else if (f.x < -5) f.x = w + 5;
            ctx.beginPath();
            ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
        }
        frame = window.requestAnimationFrame(draw);
    }

    function startSnow() {
        if (canvas || reduceMotion) return;
        canvas = document.createElement('canvas');
        canvas.id = 'snow-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        ctx = canvas.getContext('2d');
        document.body.appendChild(canvas);
        resize();
        if (!document.hidden) frame = window.requestAnimationFrame(draw);
    }

    function stopSnow() {
        if (frame) window.cancelAnimationFrame(frame);
        frame = 0;
        if (canvas) canvas.remove();
        canvas = null;
        ctx = null;
        flakes = [];
    }

    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', function () {
        if (!canvas) return;
        if (document.hidden) {
            window.cancelAnimationFrame(frame);
            frame = 0;
        } else if (!frame) {
            frame = window.requestAnimationFrame(draw);
        }
    });

    // ── ❄ toggle beside the dark mode button
    function setToggle(btn, running) {
        btn.setAttribute('aria-pressed', running ? 'true' : 'false');
        btn.setAttribute('aria-label', running ? 'Stop the snow' : 'Start the snow');
        btn.title = running ? 'Stop the snow' : 'Start the snow';
    }

    function addToggle() {
        var menu = document.querySelector('ul.nav');
        // No snow under reduced motion, so nothing for a toggle to switch
        if (!menu || reduceMotion || document.getElementById('snow-toggle')) return;
        var li = document.createElement('li');
        li.className = 'snow-toggle-item';
        var btn = document.createElement('button');
        btn.id = 'snow-toggle';
        btn.type = 'button';
        btn.textContent = '❄';
        setToggle(btn, !root.classList.contains('snow-off'));
        btn.addEventListener('click', function () {
            var off = !root.classList.contains('snow-off');
            root.classList.toggle('snow-off', off);
            saveSnowOff(off);
            setToggle(btn, !off);
            if (off) stopSnow(); else startSnow();
        });
        li.appendChild(btn);
        var dark = document.getElementById('dark-mode-toggle');
        var darkLi = dark && dark.closest('li');
        menu.insertBefore(li, darkLi && darkLi.parentNode === menu ? darkLi : null);
    }

    document.addEventListener('DOMContentLoaded', function () {
        addToggle();
        if (!root.classList.contains('snow-off')) startSnow();
    });
})();
