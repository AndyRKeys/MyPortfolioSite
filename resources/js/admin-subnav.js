// Inject the admin sub-navigation bar and mark the active link (#378).
// Non-module script — runs synchronously so the nav appears before main content.
(function () {
    var NAV_ITEMS = [
        { href: '/admin/',              label: 'Dashboard', icon: '⊞' },
        { href: '/admin/workspace/',    label: 'Workspace', icon: '🗂' },
        { href: '/admin/posts.html',    label: 'Posts',     icon: '✏' },
        { href: '/admin/travel.html',   label: 'Travel',    icon: '✈' },
        { href: '/admin/ai-blog.html',  label: 'AI Blog',   icon: '🤖' },
        { href: '/admin/deploy.html',   label: 'Deploy',    icon: '⚡' },
        { href: '/admin/media.html',    label: 'Media',     icon: '📁' },
        { href: '/admin/activity.html', label: 'Activity',  icon: '📋' },
        { href: '/admin/stats.html',    label: 'Stats',     icon: '📊' },
        { href: '/admin/settings.html', label: 'Settings',  icon: '⚙' },
    ];

    var pathname = window.location.pathname;

    // Workspace covers every page below it; the others match one page.
    function isActive(item) {
        var active = pathname === item.href;
        if (item.href === '/admin/') active = active || pathname === '/admin/index.html';
        if (item.href === '/admin/workspace/') active = pathname.indexOf(item.href) === 0;
        return active;
    }

    var nav = document.createElement('nav');
    nav.className = 'admin-subnav';
    nav.setAttribute('aria-label', 'Admin sections');

    NAV_ITEMS.forEach(function (item) {
        var a = document.createElement('a');
        a.href = item.href;
        a.className = 'admin-subnav-item';

        if (isActive(item)) {
            a.classList.add('active');
            a.setAttribute('aria-current', 'page');
        }

        a.innerHTML = '<span aria-hidden="true">' + item.icon + '</span>' +
                      '<span class="admin-subnav-label">' + item.label + '</span>';
        nav.appendChild(a);
    });

    // Insert immediately after the main <nav> element.
    var mainNav = document.querySelector('body > nav');
    if (mainNav) {
        mainNav.insertAdjacentElement('afterend', nav);
    } else {
        document.body.insertAdjacentElement('afterbegin', nav);
    }

    // The admin-subnav bar above is hidden on mobile (it only fits ~4 of its
    // 10 items and scrolling it was easy to miss, #645) — fold the same
    // sections into the hamburger menu instead, so the full menu is visible
    // there the same way it is on public pages.
    var menu = document.querySelector('ul.nav');
    if (menu) {
        var blogLink = menu.querySelector('a[href="/blog/"]');
        var anchorLi = blogLink ? blogLink.closest('li') : null;
        var fragment = document.createDocumentFragment();

        var divider = document.createElement('li');
        divider.className = 'admin-section-divider';
        divider.innerHTML = '<span class="nav-section-label">Admin</span>';
        fragment.appendChild(divider);

        NAV_ITEMS.forEach(function (item) {
            var li = document.createElement('li');
            li.className = 'admin-section-nav-item';
            var a = document.createElement('a');
            a.href = item.href;
            a.textContent = item.icon + ' ' + item.label;
            if (isActive(item)) a.setAttribute('aria-current', 'page');
            li.appendChild(a);
            fragment.appendChild(li);
        });

        if (anchorLi) {
            menu.insertBefore(fragment, anchorLi);
        } else {
            menu.appendChild(fragment);
        }
    }
}());
