/* Customer reviews, shown on /sparkies, /sparkies/demo and /estimating.
 *
 * Paste real reviews here, word for word as the customer wrote them. Nothing shows on any page
 * until this list has at least one review, so there is never an empty or made-up review box.
 *
 *   { name: 'Ben S.', role: 'Director, Example Electrical', text: 'The review, exactly as written.', source: 'Google review' }
 *
 * A page shows the first `data-reviews="N"` of them (1 beside a form, 3 in the proof section).
 */
window.TKA_REVIEWS = [
  // Ben's Google review, word for word as he wrote it (supplied by Jonah, 20 Dec 2026)
  { name: 'Ben', role: 'BDJ Electrical', source: 'Google review',
    text: 'TakeoffAI has been an absolute game changer for our productivity and accuracy for our estimating. Jonah and the team go above and beyond the program is up to date and continuously improving.' }
];

(function () {
  try {
    var list = (window.TKA_REVIEWS || []).filter(function (r) { return r && r.text && r.name; });
    if (!list.length) return;
    var stars = '<span class="rv-stars" aria-label="5 out of 5 stars">\u2605\u2605\u2605\u2605\u2605</span>';
    document.querySelectorAll('[data-reviews]').forEach(function (box) {
      var n = parseInt(box.getAttribute('data-reviews'), 10) || 1;
      list.slice(0, n).forEach(function (r) {
        var card = document.createElement('figure');
        card.className = 'rv';
        card.innerHTML = stars + '<blockquote></blockquote><figcaption><b></b><span></span></figcaption>';
        card.querySelector('blockquote').textContent = '\u201C' + r.text + '\u201D';
        card.querySelector('b').textContent = r.name;
        card.querySelector('figcaption span').textContent = [r.role, r.source].filter(Boolean).join(' \u00B7 ');
        box.appendChild(card);
      });
      box.hidden = false;
      var wrap = box.closest('[data-reviews-wrap]');
      if (wrap) wrap.hidden = false;
    });
  } catch (e) {}
})();
