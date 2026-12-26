// Offline page (#549): the admin message when the address is an admin page
// (the service worker serves offline.html there) or carries ?admin=1.
(function () {
    var isAdmin = location.pathname === '/admin' || location.pathname.indexOf('/admin/') === 0 ||
        new URLSearchParams(location.search).get('admin') === '1';
    if (!isAdmin) return;
    document.getElementById('offline-admin').hidden = false;
    document.getElementById('offline-public').hidden = true;
})();
