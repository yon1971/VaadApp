// Ask before submitting destructive forms (text comes from the translated data-confirm attribute).
document.addEventListener('submit', function (e) {
  var msg = e.target.getAttribute('data-confirm');
  if (msg && !window.confirm(msg)) e.preventDefault();
});

// Selects marked .autosubmit submit their form on change (year pickers).
document.addEventListener('change', function (e) {
  if (e.target.classList && e.target.classList.contains('autosubmit')) e.target.form.submit();
});
