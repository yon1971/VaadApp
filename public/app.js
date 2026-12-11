// Ask before submitting destructive forms (text comes from the translated data-confirm attribute).
document.addEventListener('submit', function (e) {
  var msg = e.target.getAttribute('data-confirm');
  if (msg && !window.confirm(msg)) e.preventDefault();
});
