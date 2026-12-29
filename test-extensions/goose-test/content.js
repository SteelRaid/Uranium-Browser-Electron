// Goose Test Extension content script: visible banner + title marker.
(function () {
  if (document.getElementById('goose-test-banner')) return;
  var banner = document.createElement('div');
  banner.id = 'goose-test-banner';
  banner.textContent = 'Goose Test Extension active on ' + location.hostname;
  banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
    'background:#8ab4f8;color:#202124;font:600 15px sans-serif;' +
    'padding:12px 18px;text-align:center;box-shadow:0 2px 10px rgba(0,0,0,.35)';
  document.body.appendChild(banner);
  document.title = '[Goose Ext] ' + document.title;
})();
