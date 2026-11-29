(function () {
  const escape = value => value.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function math(tex, display) {
    try { return katex.renderToString(tex, {displayMode:display, throwOnError:false, trust:false, strict:false, maxSize:20, maxExpand:500, errorColor:'#777777'}); }
    catch (_) { return escape(tex); }
  }
  marked.use({extensions:[
    {name:'displayMath',level:'block',start:src=>src.search(/\$\$|\\\[/),tokenizer(src){
      const m=/^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])(?:\n|$)?/.exec(src);
      if(m)return {type:'displayMath',raw:m[0],text:m[1]??m[2]};
    },renderer:token=>'<div class="math-display">'+math(token.text,true)+'</div>'},
    {name:'inlineMath',level:'inline',start:src=>src.search(/\$|\\\(/),tokenizer(src){
      const m=/^(?:\$(?!\$)([^\n$]+?)\$|\\\(([\s\S]+?)\\\))/.exec(src);
      if(m)return {type:'inlineMath',raw:m[0],text:m[1]??m[2]};
    },renderer:token=>math(token.text,false)}
  ]});
  // GFM splits table cells before parsing inline code. Model-generated
  // absolute-value expressions often omit the required pipe escaping.
  function protectTableCode(source) {
    let fence = null;
    let table = false;
    const lines = source.split('\n');
    return lines.map((line, index) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        return line;
      }
      if (fence) return line;
      if (!line.includes('|') || !line.trim()) { table = false; return line; }
      if (/^\s*\|?\s*:?-{3,}:?\s*\|/.test(lines[index + 1] || '')) table = true;
      if (!table) return line;
      return line.replace(/(`+)(.*?)\1(?!`)/g, (span) =>
        span.replace(/(\\*)\|/g, (match, slashes) => slashes.length % 2 ? match : slashes + '\\|'));
    }).join('\n');
  }
  const main=document.getElementById('message');
  let pending=false;
  function report(){ if(pending)return;pending=true;requestAnimationFrame(()=>{pending=false;window.webkit?.messageHandlers?.content?.postMessage({height:main.getBoundingClientRect().height});}); }
  window.renderMessage=function(source){
    main.innerHTML=DOMPurify.sanitize(marked.parse(protectTableCode(source),{gfm:true,breaks:true}),{FORBID_TAGS:['style','iframe','object','form','input'],FORBID_ATTR:['srcset'],ALLOWED_URI_REGEXP:/^(?:(?:https?|mailto|file|sandbox):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i});
    window.prepareDocument?.(main);
    main.querySelectorAll('table').forEach(table=>{const wrap=document.createElement('div');wrap.className='table-scroll';table.replaceWith(wrap);wrap.append(table);});
    main.querySelectorAll('pre').forEach(pre=>{const button=document.createElement('button');button.className='copy-code';button.textContent='复制';button.onclick=()=>window.webkit?.messageHandlers?.content?.postMessage({copy:pre.querySelector('code')?.textContent??''});pre.prepend(button);});
    report();document.fonts.ready.then(report);
  };
  main.addEventListener('click', event => {
    const a=event.target.closest('a');
    if(a){ const href=a.getAttribute('href'); if(href?.startsWith('#'))return;
      event.preventDefault();window.webkit?.messageHandlers?.content?.postMessage({link:href}); }
  });
  new ResizeObserver(report).observe(main);
})();
