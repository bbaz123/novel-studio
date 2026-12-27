/**
 * 跨「整库备份还原」的进程内代次围栏（NS-007 残余）。
 *
 * 背景：restoreDatabaseFrom 会把当前库整表替换成备份内容，但进程内仍在途的
 * 异步/延时任务（时态后台分析、影响复核、投影 outbox、记忆压缩、OCB 引擎等）
 * 醒来后如果照旧写库，就会把基于旧库得出的派生状态写进还原后的新库。
 *
 * 机制：
 *   · 全局有单调递增的 restore generation；
 *   · 后台任务通过 runInRestoreGeneration(gen, fn) 在 AsyncLocalStorage 上下文中执行，
 *     之后所有 await 续体、定时器回调、深层调用都继承这个代次；
 *   · 写库入口（时态写函数、围栏 db、OCB 引擎的 store/deps 门面）调用
 *     assertRestoreGenerationCurrent()：普通 HTTP 请求不在任务上下文里 → 按当前代次放行；
 *     旧代次任务在还原提交后 → 代次不匹配，抛 RestoreFencedError（调用方放弃写入）。
 *   · 还原失败时 rollback() 把代次恢复为旧值，旧代次任务仍有效（不受失败还原影响）。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

let generation = 1;
let restoreOpen = false;
const taskContext = new AsyncLocalStorage();

export class RestoreFencedError extends Error {
  constructor(message = '还原代次已失效：旧代次后台任务已放弃') {
    super(message);
    this.name = 'RestoreFencedError';
    this.code = 'RESTORE_FENCED';
  }
}

export function isRestoreFencedError(error) {
  return !!(error && error.code === 'RESTORE_FENCED');
}

export function currentRestoreGeneration() {
  return generation;
}

/** 当前异步执行上下文所属代次；不在后台任务上下文里时就是全局当前代次。 */
export function activeTaskGeneration() {
  const ctx = taskContext.getStore();
  return ctx ? ctx.generation : generation;
}

export function isRestoreGenerationCurrent(gen = activeTaskGeneration()) {
  return !restoreOpen && Number(gen) === generation;
}

export function assertRestoreGenerationCurrent(gen = activeTaskGeneration(), label = '') {
  if (!isRestoreGenerationCurrent(gen)) {
    throw new RestoreFencedError(label ? `还原代次已失效（${label}）：旧代次任务已放弃` : undefined);
  }
  return gen;
}

/** 在指定代次的异步上下文中运行 fn；其后所有 await 续体、深层调用都继承该代次。 */
export function runInRestoreGeneration(gen, fn) {
  const g = Number.isFinite(Number(gen)) ? Number(gen) : generation;
  return taskContext.run({ generation: g }, fn);
}

/** 捕获调用这一刻的代次，供定时器/作业派发时绑定。 */
export function captureRestoreGeneration() {
  return activeTaskGeneration();
}

/**
 * 还原提交/回滚句柄。beginRestoreGeneration() 在还原覆盖目标表之前调用：
 * 期间 restoreOpen=true（任何围栏写检查都会失败）；成功后 commit()，失败后 rollback()。
 */
export function beginRestoreGeneration() {
  const previous = generation;
  generation = previous + 1;
  restoreOpen = true;
  let settled = false;
  return {
    previous,
    generation,
    commit() {
      if (settled) return generation;
      settled = true;
      restoreOpen = false;
      return generation;
    },
    rollback() {
      if (settled) return generation;
      settled = true;
      generation = previous;
      restoreOpen = false;
      return generation;
    },
  };
}

export function isRestoreInProgress() {
  return restoreOpen;
}

/** 给 db 句柄套围栏：旧代次后台任务里的 prepare/exec/语句调用会被拒绝；普通请求与新代次照常。 */
export function fenceDatabase(db, label = 'db') {
  if (!db || typeof db.prepare !== 'function') return db;
  const guard = () => assertRestoreGenerationCurrent(undefined, label);
  const wrapStatement = (stmt) => {
    if (!stmt || typeof stmt !== 'object') return stmt;
    return new Proxy(stmt, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args) => {
          guard();
          return value.apply(target, args);
        };
      },
    });
  };
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'prepare' && typeof value === 'function') {
        return (...args) => {
          guard();
          return wrapStatement(value.apply(target, args));
        };
      }
      if (typeof value === 'function') {
        return (...args) => {
          guard();
          return value.apply(target, args);
        };
      }
      return value;
    },
  });
}
