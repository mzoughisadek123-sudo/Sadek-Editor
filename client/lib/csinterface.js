// Minimal wrapper over the CEP runtime bridge (window.__adobe_cep__).
// Covers only what this panel uses; swap for Adobe's full CSInterface.js if more is needed.
(function () {
  var cep = window.__adobe_cep__;

  function CSInterface() {}

  // Run ExtendScript in Premiere. Resolves with the string result.
  CSInterface.prototype.evalScript = function (script) {
    return new Promise(function (resolve, reject) {
      if (!cep) return reject(new Error("Not running inside a CEP host"));
      cep.evalScript(script, function (result) {
        if (typeof result === "string" && result.indexOf("EvalScript error") === 0) {
          reject(new Error(result));
        } else {
          resolve(result);
        }
      });
    });
  };

  CSInterface.prototype.getHostEnvironment = function () {
    return cep ? JSON.parse(cep.getHostEnvironment()) : null;
  };

  CSInterface.prototype.getExtensionPath = function () {
    return cep ? cep.getSystemPath("extension") : "";
  };

  window.CSInterface = CSInterface;
})();
