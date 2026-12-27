// 临时 SQLite + 回环 SSE 服务。无真实模型、无 DSH、无外部记忆库。
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const root=mkdtempSync(join(tmpdir(),'ns-stage-'))
Object.assign(process.env,{NOVELSTUDIO_DATA_DIR:root,NOVELSTUDIO_OCB_ROOT:join(root,'books'),
  NOVELSTUDIO_OV_DISABLED:'1',NOVELSTUDIO_OCB_DSH_REPAIR:'0',NOVELSTUDIO_OCB_BUDGET_CAP_CNY:''})
const {db,withTransaction}=await import('../db.js')
const { validateBlueprintScope }=await import('../ai/one-click-book/autopilot/engine.mjs')
// 共享部分不能单独触发越界，但后续独有情节、其他阶段和畸形编号仍然要拦截。
{
  const planned={chapter_id:961,index:1,plotline_id:57,goal:'林秋查验码头失踪船只登记册'}
  const next={chapter_id:962,index:2,plotline_id:57,goal:planned.goal+'并当众揭穿船主的伪证'}
  const other={chapter_id:973,index:13,plotline_id:58,goal:'打开地下仓库找回失窃粮袋'}
  const plan={outline_mode:'detail',chapters:[planned,next,other]}
  const check=fields=>validateBlueprintScope({planned,plan,blueprint:{plotline_id:57,goal:planned.goal,beats:['翻阅记录'],...fields}})
  assert.ok(check({}).ok)
  assert.ok(check({goal:next.goal}).codes.includes('OUT_OF_SCOPE'))
  const cross=check({goal:other.goal})
  assert.equal(cross.violations[0].overlap_chapter,13)
  assert.ok(!JSON.stringify(cross).includes(other.goal))
  for (const plotline_id of [0,null,false,[57],'57.0','错误']) assert.ok(!check({plotline_id}).ok)
  assert.match(check({goal:''}).violations[0].message,/本章目标/)
  console.log('PASS 同阶段共享目标、后续独有动作、跨段越界与无效编号')
}
const stages=[...'子丑寅卯辰巳午未申酉戌亥']
let fail=true,badStage=false,scenario=''
const prompts=[],blueprints=[],prose=[],proposals=[]
const fake=http.createServer(async(req,res)=>{
  let raw=''
  for await(const chunk of req) raw+=chunk.toString()
  const input=JSON.parse(raw).messages.map(m=>m.content).join('\n')
  let answer
  if(input.includes('【本批章节】')) {
    prompts.push(input)
    const nums=[...input.split('【本批章节】').pop().matchAll(/第 (\d+) 章/g)].map(m=>Number(m[1]))
    answer=nums.includes(1)&&fail?'[]':JSON.stringify(nums.map(index=>({
      index,goal:stages[Math.floor((index-1)/20)]+'时查验第'+index+'份卷宗',must_include:'封蜡',hook:'谁留下了印记'
    })))
  } else if(input.includes('结构编辑')) {
    blueprints.push(input)
    answer=JSON.stringify(scenario ? {
      ...(scenario==='wrong' ? {plotline_id:58} : {}),
      ...(scenario==='null' ? {plotline_id:null} : {}),
      ...(scenario==='change' ? {canon_changes:[{op:'add',target:'plotline',data:{title:'伪造阶段'}}]} : {}),
      goal:'林秋辨认收条上的蓝墨',beats:['翻开纸页','找出暗记','辨认笔迹'],hook:'灯灭了',target_words:600
    } : {plotline_id:badStage?1:2,goal:badStage?'子时盘点粮道':'查验本地卷宗',
      beats:['翻开纸页','找出暗记','辨认笔迹'],hook:'灯灭了',target_words:600})
  } else if(input.includes('"events"') && input.includes('"memory"')) {
    proposals.push(input)
    answer=JSON.stringify({events:[],memory:'新事实：发现蓝色墨迹',canon_changes:[]})
  } else {
    prose.push(input)
    answer='雨刚停，档案室的门已经开了。林秋在窗下找到一张收条，盖着旧印，纸角留有一星蓝墨。她把纸举高，借着天光看背面透出的字迹。\n\n'+
      '收条上的日期比那次火灾早了两年。她翻开第二本卷宗，沿着目录找下去，在缺了一页的地方摸到一截棉线。线头打着双结，断口很新。\n\n'+
      '楼梯上传来两声轻响。她合上卷宗，抬头看见守夜人站在门边，一双胶鞋还在往下滴水。他没有走进来，只把一把黄铜钥匙放到了门槛上。\n\n'+
      '林秋认得这把钥匙。半年前她亲手把它交给了码头的保管员，钥匙圈上还系着母亲留下的红绳。如今绳子不见了，齿槽里却多了一小块封蜡。\n\n'+
      '她蹲下来细看，封蜡上的纹路恰好与收条边上的缺口吻合。守夜人把帽子摘下，指了指走廊尽头。那间储藏室的门锁早已换过，旧钥匙只可能打开里面的铁柜。\n\n'+
      '门口积了一摊水。她绕过去，把收条夹进随身的笔记本，走到储藏室前敲了三下。没人回应。窗玻璃映出她身后空荡荡的长廊，守夜人已经走了。\n\n'+
      '她推开虚掩的木门，铁柜就在进门左手边。柜顶铺着积灰，只有一条窄窄的划痕，像是刚刚有人从那里抽走了什么。她用袖口拂掉灰尘，柜门上露出一个熟悉的编号。\n\n'+
      '钥匙只转了半圈便卡住。林秋退回一点，轻轻向上一提，锁舌缩了进去。柜子里面没有账本，只有一摞用棉线扎好的信，最上面的信封上写着她的名字。'
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  for(const data of [{choices:[{delta:{content:answer}}]},{choices:[],usage:{prompt_tokens:120,completion_tokens:60,total_tokens:180}}])
    res.write('data: '+JSON.stringify(data)+'\n\n')
  res.end('data: [DONE]\n\n')
})
async function bind(server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return server.address().port
}
const temp=http.createServer(), port=await bind(temp)
temp.close()
const provider=await bind(fake)
let logs='',child
async function api(path,body,expected=200,method=body?'POST':'GET'){
  const r=await fetch('http://127.0.0.1:'+port+'/api/'+path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)})
  const out=await r.json()
  assert.equal(r.status,expected,path+' '+JSON.stringify(out).slice(0,400))
  return out
}
const ocb='one-click-book/'
try {
  withTransaction(()=>{
    db.prepare("INSERT INTO works(id,title,description,outline_json,default_chapter_words) VALUES(1,'十二时段','测试书',?,600)").run(JSON.stringify({concept:'铜钟逆转',theme:'信任'}))
    for(const [i,k] of stages.entries()) db.prepare("INSERT INTO plotlines(id,work_id,title,kind,summary,position) VALUES(?,1,?,'side',?,?)").run(i+1,k+'时','独有摘要'+k+'时',i)
    const add=db.prepare('INSERT INTO chapters(id,work_id,title,position,target_words,detail_json,content) VALUES(?,1,?,?,600,?,?)')
    for(let i=1;i<=240;i++) add.run(i,'卷宗'+i,i,JSON.stringify({pov:'林秋'}),i<=20?'旧稿'+i:'')
  })
  child=spawn(process.execPath,['server.js'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,PORT:String(port)},stdio:['ignore','pipe','pipe']})
  for(const stream of [child.stdout,child.stderr]) stream.on('data',b=>logs=(logs+b).slice(-3000))
  for(let i=0;i<100;i++){
    if((await api('health').catch(()=>null))?.ready) break
    await sleep(100)
  }
  const cfg=await api('api_configs',{name:'fixture',base_url:'http://127.0.0.1:'+provider,api_key:'fixture',model:'deepseek-flash',max_tokens:4096},201)
  let work_id=1
  const config_id=cfg.id
  const wizard=async()=>{
    const w=await api(ocb+'wizard',{mode:'existing',work_id,config_id,channel:'direct'},201)
    return ocb+'wizard/'+w.wizard.wizard_id+'/'
  }
  const w=await wizard()
  const before=(await api(w+'preflight',{outline_mode:'milestone'})).preflight
  assert.equal(before.code,'NEEDS_OUTLINE_PLAN')
  assert.equal(before.outline.bound,0)
  assert.equal(before.outline.unbound[0],21)
  assert.match(before.outline.problems.join(''),/第 21.*没有有效挂靠/)
  const path='plotlines/auto-bind-chapters'
  const rev=await api(path,{work_id,dry_run:true})
  assert.equal(rev.updated,240)
  assert.equal(db.prepare('SELECT count(*) AS n FROM chapters WHERE plotline_id IS NOT NULL').get().n,0)
  const range={from_index:1,to_index:20,plotline_id:1}
  for(const items of [[range,range],[{...range,to_index:241}],[{...range,plotline_id:15}]])
    await api('plotlines/bind-chapters',{work_id,items,dry_run:false},400)
  const applied=await api(path,{work_id,dry_run:false,fingerprint:rev.fingerprint})
  assert.equal(applied.ranges[1].from,21)
  assert.equal(applied.ranges[11].to,240)
  assert.equal((await api(path,{work_id})).updated,0)
  await api('plotlines/restore-bindings',{work_id,dry_run:false,confirmed:true})
  assert.equal((await api(path,{work_id,dry_run:false})).updated,240)
  const arc=(await api(w+'preflight',{outline_mode:'arc'})).preflight
  assert.equal(arc.outline.ok,true)
  const route=ocb+'works/1/chapter-plan/generate'
  async function generate(options={}) {
    const args={work_id,channel:'direct',config_id,...options}
    const quote=await api(route,{...args,dry_run:true})
    if (!quote.blocks) return quote
    assert.ok(quote.estimated_cost>0)
    await api(route,{...args,dry_run:false},409)
    return api(route,{...args,dry_run:false,confirmed:true,quote:quote.quote})
  }
  const first=await generate()
  assert.equal(first.blocks,24)
  assert.equal(first.candidates.length,228,JSON.stringify(first.errors))
  assert.equal(first.missing.length,12)
  fail=false
  const retry=await generate({chapter_indexes:first.missing})
  assert.equal(retry.calls,1)
  for(const s of prompts) assert.equal((s.match(/独有摘要/g)||[]).length,1)
  const items=[...first.candidates,...retry.candidates]
  for(const i of [21,121,221]) assert.ok(items.find(c=>c.index===i).goal.startsWith(stages[(i-1)/20]))
  const grid=()=>api(ocb+'works/1/chapter-plan')
  assert.equal((await grid()).rows[20].goal,'')
  const save={work_id,dry_run:false,confirmed:true,items}
  await api('novel/chapter-plan/apply',{...save,items:[items[0],{chapter_id:999,goal:'错误'}]},400)
  assert.equal((await api('novel/chapter-plan/apply',save)).updated,240)
  assert.equal((await generate()).calls,0)
  assert.equal(JSON.parse((await grid()).rows[20].original).pov,'林秋')
  const mem=await api('story_memory',{work_id,summary:'离线记忆甲'},200,'PUT')
  assert.ok(mem.memory_status.pending)
  const memory=await api('story_memory?work_id=1')
  assert.equal(memory.segments[0].to_chapter,19)
  assert.ok(memory.degraded)
  console.log('PASS 240 章分配、事务恢复、24 块预览、失败续跑、目标与本地记忆')
  async function run(from,to=from) {
    const prefix=await wizard()
    await api(prefix+'step',{step:'automation',data:{chapter_range:{from,to},budget_cny:2,api_call_limit:30,words_hint:600,
      auto_propose_events:false,auto_propose_memory:true,auto_commit_memory:true,review_enabled:false,auto_repair:false}})
    await api(prefix+'step',{step:'style',data:{style_positive:'克制'}})
    const pre=(await api(prefix+'preflight',{outline_mode:'detail'})).preflight
    assert.ok(pre.outline.ok,JSON.stringify(pre.outline))
    await api(prefix+'preflight',{accepted_warning_ids:pre.warning_ids})
    const estimate=await api(prefix+'estimate',{})
    const started=await api(prefix+'confirm',{confirmed:true,accept_warnings:true,consent_hash:estimate.consent.hash},201)
    return waitForRun(started.run.run_id)
  }
  async function waitForRun(id) {
    for(let i=0;i<200;i++) {
      const detail=await api(ocb+'runs/'+id)
      if (['BLOCKED','FAILED','EXPORT_READY','COMPLETED'].includes(detail.run.status)) return detail
      await sleep(100)
    }
    throw Error('运行超时')
  }
  const good=await run(21)
  assert.equal(good.run.plan.chapters[20].plotline_id,2)
  assert.ok(good.run.plan.chapters[20].goal.startsWith('丑时'))
  assert.ok(blueprints[0]?.includes('独有摘要丑时') && blueprints[0].includes('铜钟逆转') && blueprints[0].includes('离线记忆甲') && blueprints[0].includes('21–40章'),good.run.failure_message || blueprints[0]?.slice(0,2500))
  assert.ok(!blueprints[0].includes('独有摘要寅时'))
  assert.equal(good.run.status,'EXPORT_READY',JSON.stringify([good.run.failure_code,good.run.failure_message]))
  assert.equal(good.stages[0].done,1)
  assert.ok(prose[0]?.includes('只写当前阶段的正文') && !prose[0].includes('蓝图顶层必须返回'))
  const after=await api('story_memory?work_id=1')
  assert.ok(after.pending && after.summary.includes('新事实'))
  assert.equal(after.segments.at(-1).to_chapter,20)
  const past=await api('story_memory?work_id=1&through_chapter_index=19')
  assert.ok(past.summary.includes('离线记忆甲') && !past.summary.includes('新事实'))
  assert.equal(past.segments.length,1)
  await api('story_memory',{work_id,summary:'后期真相在开头，早期经历在结尾'.repeat(100)},200,'PUT')
  const rewind=await api('story_memory?work_id=1&through_chapter_index=19')
  assert.equal(rewind.summary,'')
  assert.deepEqual(rewind.segments,[])
  const preview=await api('ai_context?chapter_id=1')
  assert.ok(preview.assembled.includes('超过 1200 字压缩提示线'))
  assert.ok(!preview.assembled.includes('后期真相') && !preview.story_memory)
  await api(ocb+'runs/'+good.run.run_id+'/cancel',{})
  const paid=prose.length, bp=blueprints.length
  badStage=true
  const bad=await run(22)
  assert.equal(bad.run.failure_code,'OUTLINE_STAGE_MISMATCH')
  assert.equal(blueprints.length-bp,2)
  assert.equal(prose.length,paid)
  console.log('PASS 第 21 章离线提交及提案入账，第 22 章越界纠正一次后阻断，未调用正文')
  // 实际章序和数据库主键不同。两阶段分成 12+8 章，模型照旧版示例省略顶层编号。
  work_id=57
  withTransaction(()=>{
    db.prepare("INSERT INTO works(id,title,description,outline_json,default_chapter_words) VALUES(57,'时光秘境','模拟书','{}',600)").run()
    const line=db.prepare("INSERT INTO plotlines(id,work_id,title,kind,summary,position) VALUES(?,57,?,'side',?,?)")
    line.run(57,'坐标秘钥闯关','辨认收条上的蓝墨',1)
    line.run(58,'粮道与门后之谜','调查失踪的粮船',2)
    const add=db.prepare("INSERT INTO chapters(id,work_id,title,position,target_words,plotline_id,detail_json,content) VALUES(?,57,?,?,600,?,?,'')")
    for(let i=1;i<=20;i++) add.run(960+i,'卷宗'+i,i,i<=12?57:58,JSON.stringify({goal:i===1?'林秋辨认收条上的蓝墨':'核实第'+i+'份卷宗的封印'}))
  })
  const check=await wizard()
  const update=db.prepare('UPDATE chapters SET detail_json=? WHERE id=?')
  const original=db.prepare('SELECT detail_json FROM chapters WHERE id=961').get().detail_json
  update.run('{}',961)
  db.prepare("UPDATE plotlines SET summary='' WHERE id=57").run()
  const gap=(await api(check+'preflight',{outline_mode:'arc'})).preflight
  assert.equal(gap.code,'NEEDS_OUTLINE_PLAN')
  assert.deepEqual(gap.outline.missing,[1])
  assert.deepEqual(gap.outline.summaryGaps,[57])
  assert.match(gap.outline.problems.join(''),/第 1 章.*无可用阶段摘要/)
  update.run(original,961)
  update.run(original,962)
  const dup=(await api(check+'preflight',{outline_mode:'detail'})).preflight
  assert.equal(dup.outline.ok,true)
  assert.deepEqual(dup.outline.repeated,[[1,2]])
  assert.ok(dup.warning_ids.includes('outline.clarity'))
  db.prepare("UPDATE plotlines SET summary='辨认收条上的蓝墨' WHERE id=57").run()
  update.run(JSON.stringify({goal:'核实第二份卷宗的封印'}),962)
  assert.equal(prose.length,paid)
  console.log('PASS 预检定位缺目标、缺摘要、重复目标，未调用正文')

  for (const [name,reason] of [['wrong',/应使用剧情线 #57.*返回了 #58/],['null',/无效编号/],['change',/越权修改剧情线/]]) {
    scenario=name
    const start=blueprints.length
    const rejected=await run(1,20)
    assert.equal(rejected.run.failure_code,'OUTLINE_STAGE_MISMATCH')
    assert.equal(rejected.run.current_chapter_id,961)
    assert.deepEqual(rejected.stages.map(s=>s.total),[12,8])
    assert.match(rejected.run.failure_message,reason)
    assert.match(blueprints.at(-1),reason)
    assert.equal(blueprints.length-start,2)
    assert.equal(prose.length,paid)
    await api(ocb+'runs/'+rejected.run.run_id+'/cancel',{})
  }
  console.log('PASS 第 1 章（ID 961）20 章 12+8：错号、显式空号、漏号且越权改线均只纠正一次并阻断正文')

  scenario='wrong'
  const pending=await run(1)
  const retryPath=ocb+'runs/'+pending.run.run_id+'/retry'
  const start=blueprints.length
  update.run(JSON.stringify({goal:'已改成另一个目标'}),961)
  assert.equal((await api(retryPath,{},409)).code,'OUTLINE_PLAN_CHANGED')
  update.run(original,961)
  db.prepare('UPDATE chapters SET plotline_id=58 WHERE id=961').run()
  assert.equal((await api(retryPath,{},409)).code,'OUTLINE_PLAN_CHANGED')
  db.prepare('UPDATE chapters SET plotline_id=57 WHERE id=961').run()
  assert.equal(blueprints.length,start)
  assert.equal(prose.length,paid)
  scenario='omit'
  await api(retryPath,{})
  const one=await waitForRun(pending.run.run_id)
  assert.equal(one.run.status,'EXPORT_READY',one.run.failure_message)
  assert.equal(blueprints.length-start,1)
  assert.equal(prose.length,paid+1)
  assert.equal(JSON.parse(blueprints.at(-1).match(/JSON 结构：(.*)/)[1]).plotline_id,57)
  for(const prompt of [blueprints.at(-1),proposals.at(-1)]) {
    assert.ok(prompt.includes('plotline 仅允许 op=update，id=57'))
    assert.ok(!prompt.includes('plotline：add'))
  }
  assert.ok(JSON.stringify(one.events).includes('已按确认计划与当前挂靠补入 #57'))
  assert.equal(one.steps.find(s=>s.step==='BLUEPRINT').detail.blueprint.plotline_id,57)
  assert.equal(one.stages[0].done,1)
  console.log('PASS 改细纲或挂靠后重试零调用，恢复原计划后漏号本地补全，1 次蓝图生成并提交第 1 章')
} catch (err) {
  console.error(logs)
  throw err
} finally {
  if(child && child.exitCode===null) {child.kill(); await once(child,'exit')}
  fake.close()
  db.close()
  rmSync(root,{recursive:true,force:true})
}
