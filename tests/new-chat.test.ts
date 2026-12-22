import { expect, test } from 'claude-code/testing'

import { EMPTY, recordSpent } from '../hooks/stats'
import { engine, settle, step, typed } from './support'

// What Claude Code 2.1.355 does: a /clear or a /resume starts `$.state` over and raises classic.SessionStart, but no
// session.start; the person's /effort and /model raise command.run and never prompt.submit.
const START = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const
const newChat = ($: any, source: 'clear' | 'resume' = 'clear') => $.classic.SessionStart({ source })
const typedCommand = ($: any, command: string, args: string) => $.command.run({ command, args, origin: { kind: 'composer' } })
const orders = async ($: any, args = '') => (await $.command.run({ command: 'orders', args })).text as string
// A store that keeps what it is given, by key.
const store = (kept: Record<string, unknown>) => ({
  'store.get': (_: unknown, e: any) => ({ value: kept[e.key] }),
  'store.keys': () => ({ value: Object.keys(kept) }),
  'store.set': (_: unknown, e: any) => {
    kept[e.key] = e.value
    return { value: undefined }
  },
  'store.delete': (_: unknown, e: any) => {
    delete kept[e.key]
    return { value: undefined }
  },
})

test('/clear keeps effort: off off, and ends a session pause', async ($: any, on: any) => {
  const t = engine(on, { orders: 'effort: off\nmodel: off\n', state: true, judge: { effort: 'low', why: 'x' } })
  await $.session.start(START)
  await orders($, 'pause subagents')
  expect(await orders($)).toContain('Effort: yours')

  await newChat($)
  expect(await orders($)).toContain('Effort: yours')
  expect(await orders($)).not.toContain('Paused')
  await typed($, 'Rework the scheduler', 't1', 'claude-opus-5-6', 'high')
  expect(t.efforts).toEqual(['high'])
  expect(t.systems).toEqual([])
})

test('an /effort the person typed holds, also across a /clear', async ($: any, on: any) => {
  const t = engine(on, { orders: 'effort: auto\n', state: true, judge: { effort: 'high', why: 'x' } })
  await $.session.start(START)
  await typed($, 'Rework the scheduler', 't1', 'claude-opus-5-6', 'medium')
  // the very level auto had applied: the request alone would not show that the person chose it
  await typedCommand($, 'effort', 'high')
  await typed($, 'Now the planner', 't2', 'claude-opus-5-6', 'high')
  expect(t.systems.length).toBe(1)
  await newChat($)
  await typed($, 'Now the renderer', 't3', 'claude-opus-5-6', 'high')
  expect(t.systems.length).toBe(1)
  expect(await orders($)).toContain('Effort: yours')
})

test('/clear puts the saved Needs you items and the savings history back', async ($: any, on: any) => {
  const check = { text: 'Sign the form', at: 1000, chat: 'a' }
  const kept: Record<string, unknown> = { 'checks:/repo': [check], 'stats:1': { at: 1000, ledger: recordSpent(EMPTY, '1970-01-01', 'verdict', { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }) } }
  const t = engine(on, { orders: 'effort: off\n', state: true, handlers: store(kept), judge: { action: 'stop', checks: ['Test on a Mac'] } })
  await $.session.start(START)
  await newChat($)
  expect(await orders($, 'checks')).toContain('Sign the form')
  expect(t.get('stats').days['1970-01-01']).toBeTruthy()

  // and a later find is saved beside them, not over them
  await $.turn.start({ turnId: 't1', prompt: 'x' })
  await $.turn.complete({ turnId: 't1', answer: 'Still untested on a Mac.', durationMs: 1000, isAborted: false, reason: 'answer' })
  await settle(200)
  expect((kept['checks:/repo'] as any[]).map(c => c.text)).toEqual(['Sign the form', 'Test on a Mac'])
})

test('/clear drops the picked model and lets the next chat pick; a chat with history never does', async ($: any, on: any) => {
  let rows: ('user' | 'assistant')[] = []
  const t = engine(on, { orders: 'effort: off\nmodel: auto\n', state: true, rows: () => rows, judge: { model: 'opus', why: 'hard' } })
  const picks = () => t.systems.filter(s => s.includes('NEW chat')).length
  await $.session.start(START)
  await typed($, 'Rework the scheduler', 't1', 'claude-sonnet-5-6')
  await newChat($)
  await typed($, 'Rework the planner', 't2', 'claude-sonnet-5-6')
  expect(picks()).toBe(2)
  expect(t.models).toEqual(['opus', 'opus'])

  // /resume: a chat that already has answers stays on the session's model
  rows = ['user', 'assistant']
  await newChat($, 'resume')
  await typed($, 'Carry on with the renderer', 't3', 'claude-sonnet-5-6')
  expect(picks()).toBe(2)
  expect(t.models.at(-1)).toBe('claude-sonnet-5-6')
})

test('/model back to the session\'s own model leaves the pick', async ($: any, on: any) => {
  const t = engine(on, { orders: 'effort: off\nmodel: auto\n', judge: { model: 'opus', why: 'hard' } })
  await $.session.start(START)
  await typed($, 'Rework the scheduler', 't1', 'claude-sonnet-5-6')
  await typedCommand($, 'model', 'sonnet')
  await typed($, 'Now the planner', 't2', 'claude-sonnet-5-6')
  expect(t.models).toEqual(['opus', 'claude-sonnet-5-6'])
})

test('a skill typed at a waiting question is the person answering', async ($: any, on: any) => {
  engine(on, { orders: 'effort: off\n', judge: { action: 'ask', decision: 'Which one?' } })
  await $.session.start(START)
  await $.turn.start({ turnId: 't1', prompt: 'x' })
  await $.turn.complete({ turnId: 't1', answer: 'Which one of these do you want?', durationMs: 1000, isAborted: false, reason: 'answer' })
  await settle(200)
  expect(await orders($)).toContain('Needs you: Which one?')
  await $.prompt.submit({ text: '/commit', command: { name: 'commit', args: '' }, origin: { kind: 'composer' }, wait: false })
  expect(await orders($)).not.toContain('Needs you')
})

test('a verdict that comes back after another turn or chat began is dropped', async ($: any, on: any) => {
  let answer = () => {}
  const t = engine(on, {
    orders: 'effort: off\n',
    handlers: { 'model.complete': () => new Promise(r => (answer = () => r({ value: { isAnswered: true, text: '{"action":"continue","reply":"Yes."}' } }))) },
  })
  await $.session.start(START)
  await $.turn.start({ turnId: 't1', prompt: 'x' })
  await $.turn.complete({ turnId: 't1', answer: 'Want me to commit?', durationMs: 1000, isAborted: false, reason: 'answer' })
  await settle()
  await t.clock.advance(500)
  await $.turn.start({ turnId: 't2', prompt: 'a background task finished' })
  answer()
  await settle(200)
  expect(t.filled).toEqual([])
})

test('a session left open for days starts a new slice, so what another session archived is not counted twice', async ($: any, on: any) => {
  const DAY = 86_400_000
  const kept: Record<string, unknown> = {}
  const U = { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  on('clock.every', { ms: 5000 }, () => ({ deny: 'no ticks: two days are 34,560 of them' })) // ahead of the mocked clock's own
  const t = engine(on, {
    orders: 'effort: auto\n', state: true, now: 10 * DAY,
    handlers: { ...store(kept), 'model.complete': () => ({ value: { isAnswered: true, text: '{"effort":"low","why":"x"}', usage: U } }) },
  })
  const counted = () => Object.values(kept).flatMap((r: any) => Object.values(r?.ledger?.days ?? {})).reduce((n: number, d: any) => n + (d.spent.effort?.n ?? 0), 0)
  await $.session.start(START)
  await typed($, 'Rename a variable', 't1', 'claude-opus-5-6')
  await settle()
  expect(counted()).toBe(1)

  // two days later another session folds that slice into the archive, then this one goes on
  const [key] = Object.keys(kept).filter(k => /^stats:\d/.test(k))
  await t.clock.advance(2 * DAY)
  kept['stats:archive'] = kept[key!]
  delete kept[key!]
  await typed($, 'Rename another', 't2', 'claude-opus-5-6')
  await settle()
  expect(counted()).toBe(2)
})

test('the cache check compares requests of one chat on one model', async ($: any, on: any) => {
  const kept: Record<string, unknown> = {}
  const t = engine(on, {
    orders: 'effort: off\nmodel: off\n', state: true, handlers: {
      ...store(kept),
      'turn.step': async function* (_: unknown, e: any) {
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1, model: e.model } }
      },
    },
  })
  const cache = async () => Object.values(t.get('stats')?.days ?? {}).reduce((n: number, d: any) => n + Object.values(d.cache ?? {}).reduce((m: number, x: any) => m + x.n, 0), 0)
  await $.session.start(START)
  await step($, 't1', 'claude-opus-5-6', { effort: 'medium' })
  await step($, 't2', 'claude-opus-5-6', { effort: 'medium' })
  await settle()
  expect(await cache()).toBe(1)
  await step($, 't3', 'claude-sonnet-5-6', { effort: 'low' }) // another model: its cache starts empty whatever the effort
  await settle()
  expect(await cache()).toBe(1)
  await newChat($)
  await step($, 't4', 'claude-sonnet-5-6', { effort: 'high' }) // another chat: so does its cache
  await settle()
  expect(await cache()).toBe(1)
})
