// Video field beside the picture field on product/service admin forms.
(function () {
  var anchor = document.getElementById('pfImagePreview') || document.getElementById('sfImagePreview');
  if (!anchor) return;
  var data = '';
  var wrap = document.createElement('div');
  wrap.innerHTML =
    '<label for="itemVideo">Video link (YouTube / TikTok / mp4 link)</label>' +
    '<input id="itemVideo" placeholder="Paste video link, or add a small video below">' +
    '<div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap">' +
    '<button class="btn btn-ghost" type="button" id="itemVideoBtn">🎬 Add video</button>' +
    '<span style="font-size:13px;color:#666">Small video only (max 1.2 MB). Bigger video: paste its link.</span>' +
    '<button class="btn btn-ghost" type="button" id="itemVideoRemove">Remove video</button></div>' +
    '<input type="file" id="itemVideoFile" accept="video/*" class="hidden">' +
    '<video id="itemVideoPreview" controls muted playsinline style="max-width:240px;border-radius:8px;margin-top:8px;display:none"></video>';
  anchor.parentNode.insertBefore(wrap, anchor.nextSibling);
  function preview(v) {
    var vp = document.getElementById('itemVideoPreview');
    if (v && !/youtube|youtu\.be|tiktok/i.test(v)) { vp.src = v; vp.style.display = ''; }
    else { vp.removeAttribute('src'); vp.style.display = 'none'; }
  }
  window.setItemVideo = function (v) {
    data = (v && v.indexOf('data:') === 0) ? v : '';
    document.getElementById('itemVideo').value = data ? '' : (v || '');
    preview(v || '');
  };
  window.getItemVideo = function () {
    return data || document.getElementById('itemVideo').value.trim();
  };
  document.getElementById('itemVideoBtn').addEventListener('click', function () {
    document.getElementById('itemVideoFile').click();
  });
  document.getElementById('itemVideoRemove').addEventListener('click', function () { window.setItemVideo(''); });
  document.getElementById('itemVideoFile').addEventListener('change', function () {
    var f = this.files && this.files[0]; if (!f) return;
    if (f.size > 1.2 * 1024 * 1024) { alert('Video is too large (max 1.2 MB). Paste a YouTube/TikTok link instead.'); this.value = ''; return; }
    var reader = new FileReader();
    reader.onload = function () {
      data = String(reader.result || '');
      document.getElementById('itemVideo').value = '';
      preview(data);
    };
    reader.onerror = function () { alert('Could not read that video. Try a video link instead.'); };
    reader.readAsDataURL(f);
  });
})();
