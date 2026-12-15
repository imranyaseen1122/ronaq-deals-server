// Storefront offers section: active offers with picture/video, copy-code button.
(function () {
  function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
  function label(o){
    if(o.discount_type==='percent')return o.value+'% OFF';
    if(o.discount_type==='fixed')return 'Rs '+o.value+' OFF';
    if(o.discount_type==='free_delivery')return 'FREE DELIVERY';
    return 'SPECIAL OFFER';
  }
  function ytId(url){
    var m=String(url||'').match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
    return m?m[1]:'';
  }
  function media(o){
    var v=String(o.video||'').trim();
    if(v){
      var id=ytId(v);
      if(id)return '<div style="aspect-ratio:16/9;background:#000"><iframe src="https://www.youtube.com/embed/'+id+'?autoplay=1&mute=1&loop=1&playlist='+id+'" title="'+esc(o.title)+'" style="width:100%;height:100%;border:0" allow="autoplay; encrypted-media" allowfullscreen loading="lazy"></iframe></div>';
      if(/^data:video\//.test(v)||/\.(mp4|webm|mov)(\?|$)/i.test(v))
        return '<video src="'+esc(v)+'" '+(o.image?'poster="'+esc(o.image)+'" ':'')+'autoplay muted loop playsinline controls style="width:100%;aspect-ratio:16/9;object-fit:cover;background:#000;display:block"></video>';
      // TikTok / other video link: show picture with a watch button
      return (o.image?'<img src="'+esc(o.image)+'" alt="" style="width:100%;aspect-ratio:16/9;object-fit:cover;display:block">':'')+
        '<div style="padding:10px 14px 0"><a class="btn btn-ghost btn-small" href="'+esc(v)+'" target="_blank" rel="noopener">▶ Watch video</a></div>';
    }
    if(o.image)return '<img src="'+esc(o.image)+'" alt="" style="width:100%;aspect-ratio:16/9;object-fit:cover;display:block">';
    return '';
  }
  fetch('/api/offers').then(function(r){return r.json();}).then(function(d){
    var offers=(d&&d.offers)||[]; if(!offers.length)return;
    var sec=document.createElement('section');
    sec.className='section'; sec.id='offers'; sec.setAttribute('aria-label','Offers'); sec.style.paddingTop='10px';
    var html='<h2>🎉 Offers</h2><div id="offersSlider" style="display:flex;gap:16px;margin-top:14px;overflow-x:auto;scroll-snap-type:x mandatory;padding-bottom:8px">';
    offers.forEach(function(o){
      html+='<article style="border:1px solid var(--line);border-radius:16px;overflow:hidden;background:var(--card,#fff);flex:0 0 min(92%,560px);scroll-snap-align:start">'+(o.link?'<a href="'+esc(o.link)+'" style="display:block;color:inherit;text-decoration:none">':'')+media(o)+(o.link?'</a>':'')+
        '<div style="padding:14px"><div style="font-weight:800;color:var(--accent,#f97316)">'+esc(label(o))+'</div>'+
        '<h3 style="margin:6px 0">'+esc(o.title)+'</h3>'+
        (o.description?'<p style="color:var(--muted);font-size:14px">'+esc(o.description)+'</p>':'')+
        (o.status==='not_started'?'<p style="font-size:13px;font-weight:700">⏳ Starts: '+esc(String(o.start_date||'').slice(0,10))+' — 3:00 AM</p>':'')+
        (o.end_date?'<p style="font-size:13px;color:var(--muted)">Ends: '+esc(String(o.end_date).slice(0,10))+'</p>':'')+
        (o.code&&o.status!=='not_started'?'<div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap"><code style="border:1px dashed var(--line);padding:6px 10px;border-radius:8px;font-weight:700">'+esc(o.code)+'</code>'+
          '<button class="btn btn-ghost btn-small" type="button" data-copy-code="'+esc(o.code)+'">Copy code</button></div>':'')+
        '</div></article>';
    });
    sec.innerHTML=html+'</div>';
    var hero=document.querySelector('.hero');
    if(hero&&hero.parentNode)hero.parentNode.insertBefore(sec,hero.nextSibling);
    else document.body.appendChild(sec);
    var slider=document.getElementById('offersSlider');
    if(slider&&offers.length>1){
      var idx=0;
      setInterval(function(){
        if(document.hidden)return;
        idx=(idx+1)%offers.length;
        var card=slider.children[idx];
        if(card)slider.scrollTo({left:card.offsetLeft-slider.offsetLeft,behavior:'smooth'});
      },5000);
    }
    sec.querySelectorAll('[data-copy-code]').forEach(function(btn){
      btn.addEventListener('click',function(){
        var code=btn.dataset.copyCode;
        function done(){btn.textContent='Copied ✓';setTimeout(function(){btn.textContent='Copy code';},2000);}
        if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(code).then(done).catch(done);
        else done();
      });
    });
  }).catch(function(){});
})();
// Category video banner: shows when a category chip with a video is tapped.
(function () {
  fetch('/api/public-settings').then(function (r) { return r.json(); }).then(function (s) {
    var map = {};
    try { map = JSON.parse(s.category_videos || '{}'); } catch (e) {}
    if (!Object.keys(map).length) return;
    document.addEventListener('click', function (e) {
      var chip = e.target.closest && e.target.closest('#categoryChips button, #categoryChips .chip');
      if (!chip) return;
      var name = chip.textContent.trim();
      var old = document.getElementById('categoryVideo');
      if (old) old.remove();
      var v = map[name]; if (!v) return;
      var div = document.createElement('div');
      div.id = 'categoryVideo';
      var m = String(v).match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
      if (m) div.innerHTML = '<iframe src="https://www.youtube.com/embed/' + m[1] + '?autoplay=1&mute=1&loop=1&playlist=' + m[1] + '" style="width:100%;aspect-ratio:16/9;border:0;border-radius:16px" allow="autoplay; encrypted-media" allowfullscreen></iframe>';
      else if (/^data:video\//.test(v) || /\.(mp4|webm|mov)(\?|$)/i.test(v))
        div.innerHTML = '<video src="' + v.replace(/"/g, '&quot;') + '" autoplay muted loop playsinline controls style="width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:16px;background:#000"></video>';
      else div.innerHTML = '<p><a class="btn btn-ghost" href="' + v.replace(/"/g, '&quot;') + '" target="_blank" rel="noopener">▶ Watch ' + name.replace(/</g, '&lt;') + ' video</a></p>';
      var anchor = document.getElementById('shop') || document.getElementById('services');
      if (anchor) anchor.insertBefore(div, anchor.children[1] || null);
    });
  }).catch(function () {});
})();
