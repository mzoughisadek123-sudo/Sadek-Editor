// Design preview only: rebuilds dev/preview.html from client/index.html, so the browser preview
// always shows the real panel. Usage: node dev/make-preview.js
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
let html = fs.readFileSync(path.join(root, "client", "index.html"), "utf8");
html = html
  .replace(/(src|href)="(?!https?:|data:|#|\.\.\/)([^"]+)"/g, (m, attr, url) => attr + '="../client/' + url + '"')
  .replace('<script src="../client/lib/csinterface.js"></script>', '<script src="stubs.js"></script>\n  <script src="../client/lib/csinterface.js"></script>')
  .replace('<script src="../client/main.js"></script>', '<script src="../client/main.js"></script>\n  <script src="gallery.js"></script>');
fs.writeFileSync(path.join(__dirname, "preview.html"), html);
console.log("dev/preview.html rebuilt from client/index.html");
