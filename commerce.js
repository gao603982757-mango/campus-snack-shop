/* 校内自取 · 与现有订单和店铺共用登录态 */
const service=(name,body)=>api('/api/commerce/'+name,body===undefined?{}:{method:'POST',body});
function slotChoices(selected=''){
  return (state.schedule?.slots||[]).map(s=>`<option ${!s.enabled?'disabled':''} ${s.name===selected?'selected':''}>${esc(s.name)}</option>`).join('');
}
function pickupInfo(o){
  return [o.slot&&'自取时段 · '+o.slot,o.note&&'备注 · '+o.note].filter(Boolean).map(t=>'<div class="hint">'+esc(t)+'</div>').join('');
}
async function changeQuantity(shopId,productId,delta){
  const d=await service('cart',{shopId,productId,delta});
  state.cart=d.cart;
  const p=productId.startsWith('bundle:')?getBundle(productId.slice(7)):getShop(shopId)?.products.find(x=>x.id===productId);
  if(p)p.stock=d.stock;
  refreshCartBadge();renderCart();renderBundles();renderTbGrid();
}
async function watchProduct(shopId,productId){
  await service('watch',{shopId,productId});toast('已登记，商家补货后将在通知中心提醒你');
}
async function groupPanel(sid,pid){
  const sh=getShop(sid),product=sh.products.find(p=>p.id===pid);
  const d=await service('groups?shop='+encodeURIComponent(sid)+'&product='+encodeURIComponent(pid));
  openModal(`<h3>${esc(product.name)} · 拼单</h3><p class="hint">每人 1 件，按商品标价 ${money(product.price)} 到校付款。满员后各自领取取件码。</p>
  ${d.groups.map(g=>`<div class="order">${esc(g.slot)} · ${g.joined}/${g.target} 人<button class="mini-btn" ${g.mine?'disabled':''} onclick="joinSnackGroup('${g.id}','${sid}','${pid}')">${g.mine?'已加入':'加入拼单'}</button></div>`).join('')}
  <form class="frow" onsubmit="event.preventDefault();joinSnackGroup('','${sid}','${pid}',this)"><label>成团人数<input name="target" type="number" min="2" max="20" value="2" required></label>
  <label>自取时段<select name="slot">${slotChoices()}</select></label><button class="submit">发起拼单</button></form>`);
}
async function joinSnackGroup(id,shopId,productId,form){
  const result=await service('groups',id?{id}:{shopId,productId,target:Number(form.elements.target.value),slot:form.elements.slot.value});
  await bootstrap();
  if(result.formed){closeModal();go('orders');toast('已成单，可查看取件码');}
  else {await groupPanel(shopId,productId);toast('已加入，等待满员');}
}
async function setHours(sid,opened){
  await service('hours',{shopId:sid,opened});await bootstrap();renderAdmin();
}
function statTable(head,rows){
  return '<div style="overflow:auto"><table style="width:100%;text-align:left;font-size:13px;border-spacing:6px"><thead><tr>'+head.map(x=>'<th>'+esc(x)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+esc(x)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
}
async function dashboardView(sid){
  const d=await service('dashboard?shop='+encodeURIComponent(sid)), today=d.days.at(-1);
  const max=Math.max(1,...d.days.map(x=>x.net)),coords=d.days.map((day,i)=>(20+i*44)+','+(84-day.net/max*66)).join(' ');
  openModal(`<h3>本店经营看板</h3><p>今日下单 ${today.ordered} 笔 · 核销净额 ${money(today.net/100)}</p>
  <p class="hint">按北京时间统计。净额为已完成订单金额扣除买家确认到账的退款，按完成日归集。</p>
  <h4>近七日核销净额</h4><svg role="img" aria-label="近七日核销净额折线图，逐日金额见下表" viewBox="0 0 306 100" style="width:100%"><path d="M20 10V84H290" fill="none" stroke="currentColor"/><polyline points="${coords}" fill="none" stroke="#278c78" stroke-width="3"/></svg>
  ${statTable(['日期','下单','完成','成交额','已退','净额'],d.days.map(r=>[r.date.slice(5),r.ordered,r.completed,...[r.gross,r.refund,r.net].map(v=>money(v/100))]))}
  <h4>待备货 · 待接单和备货中</h4>${d.prep.length?statTable(['商品','件数'],d.prep.map(r=>[r.name,r.qty])):'<p class="hint">当前没有待备商品</p>'}
  <h4>七日热销</h4>${d.hot.length?statTable(['商品','已售件数'],d.hot.map(r=>[r.name,r.qty])):'<p class="hint">暂无已完成销售</p>'}`);
}
async function refundPanel(scope,key=''){
  const query=scope==='shop'?'?shop='+encodeURIComponent(key):scope==='platform'?'?platform=1':'';
  const d=await service('refunds'+query),by=new Map();
  for(const r of d.events){if(scope==='buyer'&&r.order_id!==key)continue;if(!by.has(r.order_id))by.set(r.order_id,[]);by.get(r.order_id).push(r);}
  if(scope==='buyer'&&!by.has(key))by.set(key,[]);
  const actions={buyer:{'':['apply'],apply:['escalate'],accept:['received','escalate'],reject:['escalate'],approve:['received']},shop:{apply:['accept','reject']},platform:{escalate:['approve','deny']}};
  openModal('<h3>退款与纠纷</h3>'+([...by].map(([oid,events])=>{
    const options=actions[scope][events.at(-1)?.stage||'']||[];
    return `<section><small>订单 ${esc(oid)}</small>${events.map(r=>`<p>${esc(d.stages[r.stage])} · ${esc(new Date(r.created*1000).toLocaleString('zh-CN'))}<br>${esc(r.note)}</p>`).join('')}
    ${options.length?`<form class="frow" data-refund-order="${esc(oid)}"><select name="stage">${options.map(k=>`<option value="${k}">${esc(d.stages[k])}</option>`).join('')}</select><textarea name="note" maxlength="300" required placeholder="填写处理说明"></textarea><button class="submit">提交处理记录</button></form>`:''}</section>`;
  }).join('')||'<p>暂无退款记录</p>'));
  document.querySelectorAll('[data-refund-order]').forEach(f=>f.onsubmit=async e=>{
    e.preventDefault();await service('refunds',{orderId:f.dataset.refundOrder,stage:f.elements.stage.value,note:f.elements.note.value});await refundPanel(scope,key);
  });
}
async function readReviewImage(file){
  if(!file)return '';
  if(!['image/jpeg','image/png'].includes(file.type))throw Error('请选择 JPG 或 PNG 图片');
  const bitmap=await createImageBitmap(file);
  const scale=Math.min(1,960/Math.max(bitmap.width,bitmap.height)),canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
  canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();
  const data=canvas.toDataURL('image/jpeg',0.72);
  if(data.length>750000)throw Error('图片过大，请选择较小的照片');return data;
}
async function showCard(){
  const d=await service('card');
  openModal(`<h3>${esc(d.level)}</h3><p>累计 ${d.points} 积分</p><p>${esc(d.benefit)}</p><p class="hint">累计核销金额每满 1 元计 1 分。30 分升银卡，100 分升金卡。</p>`);
}
async function fillQrImages(){
  for(const img of document.querySelectorAll('img[data-qr]')){
    const path=img.dataset.qr;delete img.dataset.qr;
    try{const d=await api(path+'?json=1');img.src=d.data;}catch{img.alt='收款码加载失败';}
  }
}
