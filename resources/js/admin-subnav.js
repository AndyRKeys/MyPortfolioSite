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
        { href: '/admin/ai-lab.html',   label: 'AI Lab',    icon: '🧪' },
        { href: '/admin/media.html',    label: 'Media',     icon: '📁' },
        { href: '/admin/activity.html', label: 'Activity',  icon: '📋' },
        { href: '/admin/stats.html',    label: 'Stats',     icon: '📊' },
        { href: '/admin/settings.html', label: 'Settings',  icon: '⚙' },
    ];

    var pathname = window.location.pathname;

    var nav = document.createElement('nav');
    nav.className = 'admin-subnav';
    nav.setAttribute('aria-label', 'Admin sections');

    NAV_ITEMS.forEach(function (item) {
        var a = document.createElement('a');
        a.href = item.href;
        a.className = 'admin-subnav-item';

        // Workspace covers every page below it; the others match one page.
        var isActive = pathname === item.href;
        if (item.href === '/admin/') isActive = isActive || pathname === '/admin/index.html';
        if (item.href === '/admin/workspace/') isActive = pathname.indexOf(item.href) === 0;

        if (isActive) {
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
}());
