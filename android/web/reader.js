const $=id=>document.getElementById(id)
const main=$('content')
let screen='login',books=[],groups=[],book=null,chapters=[],index=0,current=null,epoch=0,timer
let query='',group=''
function make(tag,text,cls){const el=document.createElement(tag);if(text!=null)el.textContent=text;if(cls)el.className=cls;return el}
function button(text,action,cls){const el=make('button',text,cls);el.onclick=action;return el}
function message(text){$('message').textContent=text;$('message').hidden=false;clearTimeout(timer);timer=setTimeout(()=>$('message').hidden=true,3200)}
async function api(path,body){const response=await fetch('api/'+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const data=await response.json();if(!response.ok)throw Error(data.error||'请求失败');return data}
function view(name,title){epoch++;screen=name;$('title').textContent=title;$('back').hidden=!['toc','chapter'].includes(name);$('logout').hidden=name!=='shelf';$('actions').hidden=name!=='chapter';main.className='';main.replaceChildren();window.scrollTo(0,0);return epoch}
function fail(error){main.append(make('p',error.message||String(error),'muted'))}
async function login(){view('login','登录微信读书');main.className='login';main.append(make('h1','登录微信读书'),make('p','生成二维码后保存到相册，打开微信 → 扫一扫 → 相册选择二维码，确认登录。也可以用另一部手机扫码。','muted'),button('生成登录二维码',startQr,'primary'))}
async function startQr(){
  const id=view('login','登录微信读书');main.className='login'
  main.append(make('p','正在生成二维码…'))
  let qr
  try{qr=await api('auth/start',{})}catch(e){if(id===epoch){fail(e);main.append(button('重试生成',startQr))}return}
  if(id!==epoch)return
  main.replaceChildren(make('h1','微信扫码登录'))
  const img=make('img',null,'qr');img.src=qr.qrDataUrl;img.alt='微信读书登录二维码'
  const hint=make('p','等待扫码确认…','muted')
  main.append(img,make('p','保存二维码或截图，再打开微信扫一扫，从相册识别。确认后返回本 App。','muted'),
    button('保存二维码到相册',()=>{if(window.AndroidReader)AndroidReader.saveQr(qr.qrDataUrl);else message('请截图保存二维码')},'primary'),
    button('刷新二维码',startQr),hint)
  let otp='',confirmed=false, deadline=Date.now()+Math.max(60,Number(qr.expiresInSec)||180)*1000
  let wake=null, begin=false
  const resume=button('我已在微信确认，继续登录',()=>{begin=true;if(wake)wake()})
  main.append(resume)
  function delay(ms){return new Promise(resolve=>{let t=setTimeout(done,ms);function done(){clearTimeout(t);wake=null;resolve()}wake=done})}
  const onVisible=()=>{if(!document.hidden){begin=true;if(wake)wake()}}
  document.addEventListener('visibilitychange',onVisible)
  try{
    let errors=0
    while(id===epoch&&Date.now()<deadline){
      if(!begin||document.hidden){hint.textContent='请先在微信确认登录，再返回本 App；也可点击继续登录。';await delay(1000);continue}
      let r
      try{r=await api('auth/wait',{uid:qr.uid,otp})}
      catch(e){if(id!==epoch)return;errors++;hint.textContent='连接暂时中断，正在重试当前二维码…';await delay(Math.min(6000,1000*errors));continue}
      if(id!==epoch)return
      if(r.status==='ok'){await shelf();return}
      if(r.confirmed&&!confirmed){confirmed=true;deadline=Date.now()+120000;resume.textContent='继续验证登录'}
      if(r.status==='expired'||r.status==='error'){hint.textContent=r.error||'登录会话已失效，请刷新';resume.disabled=true;return}
      if(r.status==='retry'){errors++;hint.textContent=r.error||'连接暂时中断，正在重试…';await delay(Math.min(6000,1000*errors));continue}
      errors=0
      if(r.status==='need_otp'){
        hint.textContent=r.error||'请输入微信显示的验证码'
        let input=main.querySelector('input')
        if(!input){input=make('input');input.placeholder='验证码';input.inputMode='numeric';main.append(input,button('提交验证码',()=>{otp=input.value.trim();if(wake)wake()}))}
      }else{hint.textContent=r.error||'等待微信扫码确认…'}
      await delay(1500)
    }
    if(id===epoch){hint.textContent='登录等待超时，请刷新二维码';resume.disabled=true}
  }finally{document.removeEventListener('visibilitychange',onVisible)}
}

async function shelf(){const id=view('shelf','我的书架');main.append(make('p','正在加载书架…'));try{const data=await api('shelf');if(id!==epoch)return;books=data.books||[];groups=data.groups||[];renderShelf()}catch(e){if(id===epoch){main.replaceChildren();fail(e);main.append(button('重新加载',shelf),button('重新登录',async()=>{try{await api('auth/logout',{});login()}catch(e){message(e.message)}}))}}}
function renderShelf(){view('shelf','我的书架');main.append(make('h1','我的书架'));const filters=make('div',null,'filters'),search=make('input');search.placeholder='搜索书名或作者';search.value=query;const select=make('select');select.append(new Option('全部书籍',''));for(const g of groups)select.append(new Option(g.name,String(g.groupId||g.archiveId||g.name)));select.value=group;filters.append(search,select);main.append(filters);const list=make('div');main.append(list);function draw(){query=search.value;group=select.value;list.replaceChildren();const selected=groups.find(g=>String(g.groupId||g.archiveId||g.name)===group);const ids=selected?new Set((selected.bookIds||[]).map(String)):null;const found=books.filter(b=>(!ids||ids.has(String(b.bookId))||(b.groupNames||[]).includes(selected.name))&&((b.title||'')+' '+(b.author||'')).toLowerCase().includes(query.toLowerCase()));list.append(make('p',found.length+' 本书','muted'));for(const b of found){const el=button(b.title||b.bookId,()=>openBook(b),'book');el.append(make('span',b.author||''));list.append(el)}}search.oninput=draw;select.onchange=draw;draw()}
async function openBook(b){book=b;const id=view('toc',b.title||'章节目录');main.append(make('p','正在读取目录…'));try{const data=await api('chapters?bookId='+encodeURIComponent(b.bookId));if(id!==epoch)return;chapters=data.chapters||[];renderToc()}catch(e){if(id===epoch){main.replaceChildren();fail(e);main.append(button('重试',()=>openBook(b)))}}}
function renderToc(){view('toc',book.title);main.append(make('h1',book.title),make('p',chapters.length+' 个章节','muted'));for(let i=0;i<chapters.length;i++)main.append(button(chapters[i].title||'第 '+(i+1)+' 章',()=>openChapter(i),'chapter'))}
async function openChapter(i){if(i<0||i>=chapters.length)return;index=i;current=null;const ch=chapters[i],id=view('chapter',ch.title||'章节正文');main.className='reading';main.append(make('h1',ch.title||'章节正文'),make('p','正在读取章节…'));setActions();try{const data=await api('chapter?bookId='+encodeURIComponent(book.bookId)+'&chapterUid='+encodeURIComponent(ch.chapterUid));if(id!==epoch)return;current=data;main.replaceChildren(make('h1',ch.title||'章节正文'));const blocks=data.blocks||[];if(blocks.length){for(const b of blocks){if(b.type==='image'&&b.src){const img=make('img');img.alt=b.alt||'章节插图';img.loading='lazy';img.src='api/image?src='+encodeURIComponent(b.src);main.append(img)}else if(b.type==='table'){main.append(make('pre',b.markdown||(b.rows||[]).map(r=>Array.isArray(r)?r.join(' | '):String(r)).join('\n'),'table'))}else if(b.text){main.append(make('p',b.text))}}}else main.append(make('p',data.text||'本章无可显示正文'));setActions()}catch(e){if(id===epoch){main.replaceChildren();fail(e);main.append(button('重试',()=>openChapter(i)));setActions()}}}
function setActions(){$('prev').disabled=index===0;$('next').disabled=index===chapters.length-1;$('copy').disabled=!current||!(current.text||current.markdown);$('share').disabled=$('copy').disabled}
function chapterText(){return ['# '+book.title,book.author?'作者：'+book.author:'','## '+(chapters[index].title||''),'',current.markdown||current.text||''].filter((v,i)=>v||i===3).join('\n')}
$('copy').onclick=async()=>{if(!current)return;try{const text=chapterText();if(window.AndroidReader){if(!AndroidReader.copy(text))throw Error("章节过长或系统剪贴板不可用")}else await navigator.clipboard.writeText(text);message('已复制本章')}catch(e){message('复制失败：'+e.message)}}
$('share').onclick=()=>{if(!current)return;if(window.AndroidReader)AndroidReader.share(chapterText());else message('请复制后粘贴')}
$('prev').onclick=()=>openChapter(index-1);$('next').onclick=()=>openChapter(index+1)
window.readerBack=()=>{if(screen==='chapter'){renderToc();return true}if(screen==='toc'){renderShelf();return true}return false}
$('back').onclick=window.readerBack;$('logout').onclick=async()=>{if(!confirm('退出当前微信读书账号？'))return;try{await api('auth/logout',{});books=[];groups=[];query='';group='';login()}catch(e){message(e.message)}}
try{const data=await api('status');if(data.loggedIn)await shelf();else await login()}catch(e){await login();fail(e)}
