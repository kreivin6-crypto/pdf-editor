(function () {
  var HASH = "6ea7f720a822d94a1ff286a026553031d726d280380aaddaf3b5bb65df45bd7b";
  var KEY = "pdfEditorGate";
  var loaded = false;

  var gate = document.getElementById("gate");
  var form = document.getElementById("gateForm");
  var input = document.getElementById("gatePass");
  var error = document.getElementById("gateError");

  function sha256(text) {
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)).then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) {
        return b.toString(16).padStart(2, "0");
      }).join("");
    });
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.body.appendChild(s);
    });
  }

  function unlock() {
    if (loaded) return;
    loaded = true;
    document.body.classList.remove("locked");
    gate.hidden = true;
    loadScript("vendor/pdf.min.js")
      .then(function () { return loadScript("vendor/pdf-lib.min.js"); })
      .then(function () { return loadScript("app.js"); })
      .catch(function () {
        alert("Не удалось загрузить файлы редактора.");
      });
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    sha256(input.value).then(function (h) {
      if (h === HASH) {
        try { localStorage.setItem(KEY, HASH); } catch (err) {}
        unlock();
      } else {
        error.hidden = false;
        input.select();
      }
    });
  });

  input.addEventListener("input", function () {
    error.hidden = true;
  });

  try {
    if (localStorage.getItem(KEY) === HASH) unlock();
  } catch (err) {}

  if (!loaded) input.focus();
})();
