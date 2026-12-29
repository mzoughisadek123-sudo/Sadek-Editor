// Small, safe Markdown renderer for Claude's replies: everything is HTML-escaped first, then a
// limited set of formatting is applied. Timestamps (1:23, 01:02:03, 12.5s) become playhead links,
// and ```json blocks (machine data for the panel) are replaced by a short note.
(function (root) {
  function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function toSeconds(stamp) {
    if (/s$/.test(stamp)) return parseFloat(stamp);
    var parts = stamp.split(":").map(Number);
    return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  }

  // Applied to already-escaped text.
  function inline(s) {
    return s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
      .replace(/\b(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\b(?!\s*(?:am|pm))/gi, function (m, stamp) {
        return '<a class="ts" data-t="' + toSeconds(stamp) + '" title="Jump to ' + stamp + '">' + stamp + "</a>";
      });
  }

  function render(markdown) {
    var text = markdown.replace(/\r\n?/g, "\n");
    // Panel data blocks (complete or still streaming) are hidden from the chat.
    text = text.replace(/```json[\s\S]*?(```|$)/g, "\n\u0000DATA\u0000\n");
    var out = [];
    var list = null;
    var code = null;

    function closeList() {
      if (list) { out.push("</" + list + ">"); list = null; }
    }

    text.split("\n").forEach(function (raw) {
      if (code !== null) {
        if (/^```/.test(raw)) { out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>"); code = null; }
        else code.push(raw);
        return;
      }
      if (/^```/.test(raw)) { closeList(); code = []; return; }
      if (raw === "\u0000DATA\u0000") { closeList(); out.push('<div class="data-note">Details are in the card below.</div>'); return; }
      var line = escapeHtml(raw);
      var m;
      if ((m = line.match(/^\s*#{1,6}\s+(.*)$/))) { closeList(); out.push('<p class="h">' + inline(m[1]) + "</p>"); return; }
      if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
        if (list !== "ul") { closeList(); out.push("<ul>"); list = "ul"; }
        out.push("<li>" + inline(m[1]) + "</li>");
        return;
      }
      if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
        if (list !== "ol") { closeList(); out.push("<ol>"); list = "ol"; }
        out.push("<li>" + inline(m[1]) + "</li>");
        return;
      }
      closeList();
      if (!line.trim()) { out.push('<div class="gap"></div>'); return; }
      out.push("<p>" + inline(line) + "</p>");
    });
    if (code !== null) out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
    closeList();
    return out.join("").replace(/(<div class="gap"><\/div>)+/g, '<div class="gap"></div>');
  }

  var api = { render: render, escapeHtml: escapeHtml };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEMarkdown = api;
})(typeof window !== "undefined" ? window : null);
