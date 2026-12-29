// Design preview only: serves the extension folder so dev/preview.html can be opened in a browser.
// Usage: node dev/serve.js [port]   then open http://localhost:<port>/dev/preview.html#gallery
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const port = Number(process.argv[2]) || 8765;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

http.createServer((req, res) => {
  let url;
  try { url = decodeURIComponent(req.url.split("?")[0]); }
  catch { res.writeHead(400); return res.end(); }
  if (url === "/") url = "/dev/preview.html";
  if (!/^\/(dev|client)(\/[A-Za-z0-9_-]+)+\.(html|js|css|svg|png)$/.test(url)) {
    res.writeHead(403); return res.end();
  }
  const file = path.join(root, url);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(data);
  });
}).listen(port, "127.0.0.1", () => console.log("Preview on http://localhost:" + port + "/dev/preview.html"));
