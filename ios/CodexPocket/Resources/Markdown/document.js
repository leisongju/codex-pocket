// Remote image URLs never load directly: document CSP permits only our handler.
// The handler bounds concurrency, uses SSH/cache and downsamples off the UI actor.
window.prepareDocument = function(main) {
  main.querySelectorAll('img').forEach(img => {
    const source=img.getAttribute('src');
    if (!source || source.startsWith('data:')) return;
    img.removeAttribute('src'); img.loading='lazy'; img.decoding='async';
    img.style.minHeight='80px';
    const resource='pocket-resource://image?src='+encodeURIComponent(source);
    img.onload=()=>{img.style.minHeight='';img.setAttribute('aria-label',(img.alt||'图片')+'，已加载');};
    img.onerror=()=>{
      if(img.nextSibling?.className==='image-failure')return;
      const retry=document.createElement('button');retry.className='image-failure';
      retry.textContent='图片未加载 · 点击重试';
      retry.onclick=()=>{retry.remove();img.src=resource+'&retry='+Date.now();};
      img.after(retry);
    };
    img.onclick=()=>window.webkit?.messageHandlers?.content?.postMessage({link:source});
    img.src=resource;
  });
};
