// Admin Offers editor: add/edit/delete offers with picture + video.
// Saved DB-backed via /api/admin/settings (namespaced offers key per store).
(function () {
  var tab = document.getElementById('tab-settings');
  if (!tab) return;
  var isDeals = document.title.indexOf('Digital') === -1;
  var CATS = isDeals
    ? ['all','Electronics','Fashion','Home & Kitchen','Beauty & Personal Care','Mobile Accessories','Sports & Fitness','Toys & Gifts','Other Products']
    : ['all','video','design','setup','social','extra'];
  var offers = [], editIndex = -1, imageData = '', videoData = '';
  var wrap = document.createElement('div');
  wrap.innerHTML = '<h3>🎉 Offers / Ads</h3>' +
    '<p style="font-size:14px;color:var(--muted)">Add offers with a picture and video. Active offers show on the store homepage. Give a code so customers can use the discount at checkout/order.</p>' +
    '<div id="offersAdminBody">Loading offers…</div>';
  tab.appendChild(wrap);
  function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
  function label(o){
    if(o.discount_type==='percent')return o.value+'% OFF';
    if(o.discount_type==='fixed')return 'Rs '+o.value+' OFF';
    if(o.discount_type==='free_delivery')return 'FREE DELIVERY';
    return 'SPECIAL OFFER';
  }
  function render(){
    var body=document.getElementById('offersAdminBody'); if(!body)return;
    var html='';
    if(!offers.length)html+='<p style="color:var(--muted)">No offers yet. Add your first offer below.</p>';
    offers.forEach(function(o,i){
      html+='<div style="border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:10px;display:flex;gap:12px;flex-wrap:wrap;align-items:center">'+
        (o.image?'<img src="'+esc(o.image)+'" alt="" style="width:90px;height:60px;object-fit:cover;border-radius:8px">':'')+
        '<div style="flex:1;min-width:180px"><strong>'+esc(o.title)+'</strong> — '+esc(label(o))+
        (o.code?' · Code: <code>'+esc(o.code)+'</code>':'')+
        '<br><span style="font-size:13px;color:var(--muted)">'+(o.active===false?'Off':'On')+
        (o.start_date?' · From '+esc(o.start_date):'')+(o.end_date?' · Ends '+esc(o.end_date):'')+
        ' · '+(o.category&&o.category!=='all'?esc(o.category):'All '+(isDeals?'products':'services'))+
        (o.video?' · 🎬 Video':'')+'</span></div>'+
        '<button class="btn btn-ghost btn-small" type="button" data-offer-up="'+i+'">⬆️</button>'+'<button class="btn btn-ghost btn-small" type="button" data-offer-down="'+i+'">⬇️</button>'+'<button class="btn btn-ghost btn-small" type="button" data-offer-edit="'+i+'">✏️ Edit</button>'+
        '<button class="btn btn-ghost btn-small" type="button" data-offer-del="'+i+'">🗑️ Delete</button></div>';
    });
    html+='<form id="offerForm" style="border-top:1px solid var(--line);padding-top:14px;margin-top:6px">'+
      '<h4 id="offerFormTitle">'+(editIndex>=0?'Edit offer':'Add offer')+'</h4>'+
      '<label>Offer title *</label><input id="of_title" required placeholder="e.g. Winter Sale">'+
      '<label>Description</label><textarea id="of_description" placeholder="Short details for customers"></textarea>'+
      '<label>Discount type</label><select id="of_type">'+
        '<option value="percent">Percent off (%)</option><option value="fixed">Fixed amount off (Rs)</option>'+
        '<option value="free_delivery">Free delivery</option><option value="custom">Custom text offer</option></select>'+
      '<label>Value (% or Rs)</label><input id="of_value" type="number" min="0" value="10">'+
      '<label>Coupon code (optional)</label><input id="of_code" placeholder="e.g. SALE10">'+
      '<label>Link when tapped (optional: product/category page or WhatsApp link)</label><input id="of_link" placeholder="https://...">'+'<label>Applies to</label><select id="of_category">'+CATS.map(function(c){return '<option value="'+esc(c)+'">'+(c==='all'?'All '+(isDeals?'products':'services'):esc(c))+'</option>';}).join('')+'</select>'+
      '<label>Start date</label><input id="of_start" type="date">'+
      '<label>End date</label><input id="of_end" type="date">'+
      '<label><input type="checkbox" id="of_active" style="width:auto" checked> Offer is ON</label>'+
      '<label>Picture</label><input id="of_image" placeholder="Paste image link, or add a picture below">'+
      '<div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap"><button class="btn btn-ghost btn-small" type="button" id="of_imgbtn">📷 Add picture</button>'+
      '<button class="btn btn-ghost btn-small" type="button" id="of_imgremove">Remove picture</button></div>'+
      '<input type="file" accept="image/*" class="hidden" id="of_imgfile">'+
      '<img id="of_imgpreview" alt="" style="max-width:200px;max-height:140px;object-fit:cover;border-radius:8px;margin-top:8px;display:none">'+
      '<label>Video link (YouTube / TikTok / mp4 link)</label><input id="of_video" placeholder="Paste video link, or add a small video below">'+
      '<div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap"><button class="btn btn-ghost btn-small" type="button" id="of_vidbtn">🎬 Add video</button>'+
      '<button class="btn btn-ghost btn-small" type="button" id="of_vidremove">Remove video</button></div>'+
      '<p style="font-size:13px;color:var(--muted)">Small video file only (max 1.2 MB). For a bigger video, paste its YouTube/TikTok link above.</p>'+
      '<input type="file" accept="video/*" class="hidden" id="of_vidfile">'+
      '<video id="of_vidpreview" controls muted playsinline style="max-width:260px;border-radius:8px;margin-top:8px;display:none"></video>'+
      '<div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap"><button class="btn btn-red" type="submit" id="offerSaveBtn">'+(editIndex>=0?'Save offer':'Add offer')+'</button>'+
      (editIndex>=0?'<button class="btn btn-ghost" type="button" id="offerCancelBtn">Cancel edit</button>':'')+'</div>'+
      '<div class="form-error hidden" id="offerError"></div><div class="form-ok hidden" id="offerOk"></div></form>';
    body.innerHTML=html;
    bind();
    if(editIndex>=0)fill(offers[editIndex]);
  }
  function fill(o){
    document.getElementById('of_title').value=o.title||'';
    document.getElementById('of_description').value=o.description||'';
    document.getElementById('of_type').value=o.discount_type||'percent';
    document.getElementById('of_value').value=o.value||0;
    document.getElementById('of_code').value=o.code||'';
    document.getElementById('of_category').value=o.category||'all';
    document.getElementById('of_link').value=o.link||'';
    document.getElementById('of_start').value=String(o.start_date||'').slice(0,10);
    document.getElementById('of_end').value=String(o.end_date||'').slice(0,10);
    document.getElementById('of_active').checked=o.active!==false;
    imageData=(o.image&&o.image.indexOf('data:')===0)?o.image:'';
    document.getElementById('of_image').value=imageData?'':(o.image||'');
    var p=document.getElementById('of_imgpreview');
    if(o.image){p.src=o.image;p.style.display='';}
    videoData=(o.video&&o.video.indexOf('data:')===0)?o.video:'';
    document.getElementById('of_video').value=videoData?'':(o.video||'');
    var vp=document.getElementById('of_vidpreview');
    if(o.video&&!/youtube|youtu\.be|tiktok/i.test(o.video)){vp.src=o.video;vp.style.display='';}
  }
  function saveAll(msg){
    return fetch('/api/admin/settings',{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({settings:{offers:JSON.stringify(offers)}})})
      .then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.error||'Save failed');return d;});})
      .then(function(){editIndex=-1;imageData='';videoData='';render();
        var ok=document.getElementById('offerOk');if(ok){ok.textContent=msg;ok.classList.remove('hidden');}});
  }
  function bind(){
    document.querySelectorAll('[data-offer-edit]').forEach(function(b){
      b.addEventListener('click',function(){editIndex=parseInt(b.dataset.offerEdit,10);render();
        document.getElementById('offerForm').scrollIntoView({behavior:'smooth'});});
    });
    document.querySelectorAll('[data-offer-up]').forEach(function(b){
      b.addEventListener('click',function(){var i=parseInt(b.dataset.offerUp,10);if(i<=0)return;
        var t=offers[i-1];offers[i-1]=offers[i];offers[i]=t;saveAll('Offer order saved.').catch(function(e){alert(e.message);load();});});
    });
    document.querySelectorAll('[data-offer-down]').forEach(function(b){
      b.addEventListener('click',function(){var i=parseInt(b.dataset.offerDown,10);if(i>=offers.length-1)return;
        var t=offers[i+1];offers[i+1]=offers[i];offers[i]=t;saveAll('Offer order saved.').catch(function(e){alert(e.message);load();});});
    });
    document.querySelectorAll('[data-offer-del]').forEach(function(b){
      b.addEventListener('click',function(){
        if(!confirm('Delete this offer?'))return;
        offers.splice(parseInt(b.dataset.offerDel,10),1);
        saveAll('Offer deleted.').catch(function(e){alert(e.message);load();});
      });
    });
    var cancel=document.getElementById('offerCancelBtn');
    if(cancel)cancel.addEventListener('click',function(){editIndex=-1;imageData='';videoData='';render();});
    document.getElementById('of_imgbtn').addEventListener('click',function(){document.getElementById('of_imgfile').click();});
    document.getElementById('of_imgremove').addEventListener('click',function(){
      imageData='';document.getElementById('of_image').value='';
      var p=document.getElementById('of_imgpreview');p.removeAttribute('src');p.style.display='none';});
    document.getElementById('of_imgfile').addEventListener('change',function(){
      var f=this.files&&this.files[0];if(!f)return;
      var img=new Image();
      img.onload=function(){
        var scale=Math.min(1,900/Math.max(img.width,img.height));
        var c=document.createElement('canvas');
        c.width=Math.round(img.width*scale);c.height=Math.round(img.height*scale);
        c.getContext('2d').drawImage(img,0,0,c.width,c.height);
        imageData=c.toDataURL('image/jpeg',0.8);
        document.getElementById('of_image').value='';
        var p=document.getElementById('of_imgpreview');p.src=imageData;p.style.display='';
        URL.revokeObjectURL(img.src);
      };
      img.onerror=function(){alert('Could not read that image. Try another photo.');};
      img.src=URL.createObjectURL(f);
    });
    document.getElementById('of_vidbtn').addEventListener('click',function(){document.getElementById('of_vidfile').click();});
    document.getElementById('of_vidremove').addEventListener('click',function(){
      videoData='';document.getElementById('of_video').value='';
      var vp=document.getElementById('of_vidpreview');vp.removeAttribute('src');vp.style.display='none';});
    document.getElementById('of_vidfile').addEventListener('change',function(){
      var f=this.files&&this.files[0];if(!f)return;
      if(f.size>1.2*1024*1024){alert('Video is too large (max 1.2 MB). Paste a YouTube/TikTok link instead.');this.value='';return;}
      var reader=new FileReader();
      reader.onload=function(){
        videoData=String(reader.result||'');
        document.getElementById('of_video').value='';
        var vp=document.getElementById('of_vidpreview');vp.src=videoData;vp.style.display='';
      };
      reader.onerror=function(){alert('Could not read that video. Try a video link instead.');};
      reader.readAsDataURL(f);
    });
    document.getElementById('offerForm').addEventListener('submit',function(e){
      e.preventDefault();
      var err=document.getElementById('offerError');err.classList.add('hidden');
      var o={
        id:editIndex>=0?(offers[editIndex].id||('offer-'+Date.now())):('offer-'+Date.now()),
        title:document.getElementById('of_title').value.trim(),
        description:document.getElementById('of_description').value.trim(),
        discount_type:document.getElementById('of_type').value,
        value:Number(document.getElementById('of_value').value)||0,
        code:document.getElementById('of_code').value.trim().toUpperCase(),
        category:document.getElementById('of_category').value,
        link:document.getElementById('of_link').value.trim(),
        start_date:document.getElementById('of_start').value,
        end_date:document.getElementById('of_end').value,
        active:document.getElementById('of_active').checked,
        image:imageData||document.getElementById('of_image').value.trim(),
        video:videoData||document.getElementById('of_video').value.trim()
      };
      if(!o.title){err.textContent='Offer title is required.';err.classList.remove('hidden');return;}
      if(o.code&&!/^[A-Z0-9_-]{3,30}$/.test(o.code)){err.textContent='Code must be 3-30 letters/numbers.';err.classList.remove('hidden');return;}
      if(editIndex>=0)offers[editIndex]=o;else offers.push(o);
      saveAll(editIndex>=0?'Offer saved.':'Offer added. It will show on the store homepage.')
        .catch(function(e2){err.textContent=e2.message;err.classList.remove('hidden');load();});
    });
  }
  function load(){
    fetch('/api/admin/settings').then(function(r){return r.json();}).then(function(d){
      try{offers=JSON.parse((d.settings&&d.settings.offers)||'[]');}catch(e){offers=[];}
      if(!Array.isArray(offers))offers=[];
      render();
    }).catch(function(){});
  }
  document.querySelectorAll('.tab').forEach(function(t){
    t.addEventListener('click',function(){if(t.dataset.tab==='settings')load();});
  });
  var timer=setInterval(function(){
    if(!tab.classList.contains('hidden')){clearInterval(timer);load();}
  },800);
  load();
})();
