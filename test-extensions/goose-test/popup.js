document.getElementById('btn').addEventListener('click', function () {
  document.getElementById('out').textContent = 'Popup script works. Extension ID: ' +
    (window.chrome && chrome.runtime ? chrome.runtime.id : 'unknown');
});
