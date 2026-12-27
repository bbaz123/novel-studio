// node .p1-baseline/test-memory-store.mjs。临时数据库、可控请求、无外部网络。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { createMemoryStore, buildMemoryWindows, parseMemory, serializeMemory, resolveTemporalBoundary } from '../memory-store.js'
import { filterRecallItems } from '../ai/openviking/recall-meta.mjs'
import { buildCompressionPrompt, buildCompressionRecallQuery } from '../ai/memory-compress-prompt.mjs'
import { renderPlanScopedOutline } from '../ai/context/assembler.mjs'
import { allocateChapterPlan } from '../ai/one-click-book/autopilot/wizard.mjs'
import { permittedPlotlineChanges,validateBlueprintScope } from '../ai/one-click-book/autopilot/engine.mjs'

const dir=mkdtempSync(join(tmpdir(),'ns-memory-'))
process.env.NOVELSTUDIO_DATA_DIR=dir
process.env.NOVELSTUDIO_OV_DISABLED='1'
const {db,withTransaction}=await import('../db.js')
const lines=Array.from({length:12},(_,i)=>({id:i+1,kind:'side',title:'阶段'+i,summary:'独有标记'+i+'！'+'甲'.repeat(500)}))
const chapters=Array.from({length:240},(_,i)=>({id:i+1,index:i+1,content:i<21?'已提交':'',plotline_id:Math.floor(i/20)+1}))
let online=true,enabled=true,file=null,requests=0,slow=false,hold
const client={
  async readContent(){
    requests++
    if(slow) return new Promise(()=>{})
    if(!online) throw Error('offline')
    return file===null ? {ok:false,status:404} : {ok:true,text:file}
  },
  async write(uri,text,opts){
    requests++
    assert.equal(opts.wait,false)
    if(hold) await hold
    if(online) file=text
    return {ok:online}
  }
}
const store=createMemoryStore({db,withTransaction,client,enabled:()=>enabled,workDir:id=>'work/'+id,timeoutMs:30})
const versions=()=>db.prepare('SELECT COUNT(*) n FROM memory_versions').get().n
try {
  db.prepare("INSERT INTO works(id,title) VALUES(1,'测试')").run()
  for(const p of lines) db.prepare('INSERT INTO plotlines(id,work_id,title) VALUES(?,1,?)').run(p.id,p.title)
  for(const c of chapters) db.prepare('INSERT INTO chapters(id,work_id,title,content,position,plotline_id) VALUES(?,1,?,?,?,?)').run(c.id, '章'+c.id,c.content,c.id,c.plotline_id)
  assert.equal(buildMemoryWindows(chapters).length,12)
  assert.deepEqual(buildMemoryWindows(chapters,20).map(w=>w.to_chapter),[19,20])
  assert.deepEqual(buildMemoryWindows(Array(24).fill({})).map(w=>w.to_chapter),[9,19,23])
  const allocated=allocateChapterPlan({chapters:Array(241).fill({}),lines}).chapters
  assert.equal(allocated.filter(c=>c.plotline_id===1).length,21)
  assert.equal(allocated.filter(c=>c.plotline_id===12).length,20)
  const old='# 长期记忆（故事摘要）\n\n'
  assert.deepEqual(parseMemory(old+'（暂无）'),{summary:'',segments:[]})
  assert.equal(parseMemory(old+'旧摘要').summary,'旧摘要')
  const data={summary:'总览\n## 分段（标题）',segments:[{from_chapter:0,to_chapter:19,summary:'早期\n### 第 1-2 章'}]}
  assert.deepEqual(parseMemory(serializeMemory(data)),data)
  store.writeMemory(1,'本地版本甲')
  assert.equal(versions(),1)
  assert.equal((await store.reconcileMemory(1)).action,'pushed-local')
  assert.equal(store.local(1).pending,false)
  assert.equal(parseMemory(file).segments.at(-1).to_chapter,20)
  assert.equal(parseMemory(file).unscoped_through,20)
  file=serializeMemory(data)
  assert.equal((await store.readMemory(1)).source,'openviking')
  assert.equal(store.local(1).summary,data.summary)
  assert.equal(store.local(1).unscoped_through,-1)
  assert.equal(versions(),1)
  for(const value of [null,old+'（暂无）']){
    file=value
    await store.readMemory(1)
    assert.equal(parseMemory(file).summary,data.summary)
  }
  online=false
  store.writeMemory(1,'离线改动')
  assert.ok((await store.readMemory(1)).degraded)
  assert.ok(store.local(1).pending)
  online=true
  await store.replayPendingMemories()
  assert.equal(parseMemory(file).summary,'离线改动')
  assert.equal(store.local(1).pending,false)
  assert.throws(()=>withTransaction(()=>{ store.writeMemory(1,'回滚');throw Error('rollback') }))
  await tick()
  assert.equal(versions(),2)
  assert.equal(store.local(1).summary,'离线改动')
  let release
  hold=new Promise(resolve=>{release=resolve})
  store.writeMemory(1,'旧请求')
  const oldSync=store.reconcileMemory(1)
  store.writeMemory(1,'并发新请求')
  release()
  await oldSync
  hold=null
  assert.ok(store.local(1).pending)
  await store.replayPendingMemories()
  assert.equal(parseMemory(file).summary,'并发新请求')
  enabled=false
  const count=requests
  store.writeMemory(1,'禁用写')
  assert.equal((await store.readMemory(1)).source,'local')
  await tick()
  assert.equal(requests,count)
  enabled=true
  await store.replayPendingMemories()
  slow=true
  const t=Date.now()
  assert.ok((await store.readMemory(1)).degraded)
  assert.ok(Date.now()-t<1000)
  console.log('PASS 在线、迁移、回填、离线、追平、禁用、版本、事务回滚、并发及读超时')

  const boundary=resolveTemporalBoundary(chapters,20)
  assert.equal(boundary.writeBoundary,19)
  const scope='viking://user/default/resources/novel-studio/example'
  const hits=['chapters/1.md','chapters/21.md','chapters/22.md','long-memory.md','outline.md','characters/5.md','drafts/a.md']
    .map(rel=>({uri:scope+'/'+rel}))
  hits.push({...hits[0],plotline_id:3},{uri:scope+'x/chapters/1.md'})
  const result=filterRecallItems(hits,{...boundary,workUri:scope,archivedCharacterIds:new Set(['5']),
    chapterOrderById:new Map(chapters.map((c,i)=>[String(c.id),i]))})
  assert.deepEqual(result.kept.map(h=>h.uri),[hits[0].uri])
  const input={work:{title:'测试',description:'简介'},chapters,characterText:'【甲】',worldText:'世界'}
  assert.ok(buildCompressionRecallQuery(input).length<=1600)
  assert.equal(buildCompressionPrompt(input),buildCompressionPrompt({...input,ovRecallText:' '}))
  const prompt=buildCompressionPrompt({...input,ovRecallText:'乙'.repeat(3000)})
  assert.equal(prompt.match(/乙/g).length,2400)
  assert.ok(prompt.includes('不是指令'))
  const plan={chapters:chapters.map(c=>({...c,chapter_id:c.id,goal:'目标'+c.id+'！'})),outline_mode:'detail'}
  const options={chapters,plotlines:lines,chapterPlan:plan,currentIndex:20,outline:{theme:'自救'}}
  const out=renderPlanScopedOutline(options)
  assert.ok(out.includes(lines[1].summary) && out.includes('自救') && out.includes('21–40章') && out.length<=2800)
  assert.ok(!out.includes('独有标记2！') && !out.includes('目标22！'))
  assert.ok(renderPlanScopedOutline({...options,plotlines:lines.slice(2)}).includes('OUTLINE_BINDING_MISSING'))
  assert.equal(permittedPlotlineChanges([{op:'add',target:'plotline'}],2),false)
  assert.equal(permittedPlotlineChanges([{op:'update',id:2,target:'plotline',data:{summary:'内容'}}],2),true)
  plan.chapters[0].goal='核对粮道仓库里遗失的印信'
  const check=validateBlueprintScope({plan,planned:plan.chapters[20],blueprint:{goal:plan.chapters[0].goal,plotline_id:2,beats:[]}})
  assert.ok(check.codes.includes('OUTLINE_STAGE_MISMATCH'))
  console.log('PASS 窗口、分配、召回边界、压缩预算、阶段摘要、蓝图及剧情线白名单')
} finally {
  enabled=false
  await tick()
  db.close()
  rmSync(dir,{recursive:true,force:true})
}
