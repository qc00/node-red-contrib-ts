import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { it } from 'node:test';
import { Compiler } from '../src/runtime/compiler-interface';
import { startTypeScriptCompiler, type TypeScriptCompiler } from '../src/runtime/compiler-process';

const log = { info() {}, warn() {} };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function fakeCompiler() {
    const exit = new AbortController();
    let closes = 0;
    const compiler = {
        exitSignal: exit.signal,
        close: async () => { closes++; exit.abort(); },
    } as TypeScriptCompiler;
    return { compiler, exit: () => exit.abort(), closes: () => closes };
}

/** A compiler whose processes are fakes, kept in the order they started. */
function fakeProcesses(logger = log, failingStarts = new Set<number>()) {
    const fakes: ReturnType<typeof fakeCompiler>[] = [];
    let starts = 0;
    const compiler = new Compiler('.', logger, async () => {
        if (failingStarts.has(starts++)) throw new Error('startup failed');
        const fake = fakeCompiler();
        fakes.push(fake);
        return fake.compiler;
    });
    return { compiler, fakes, starts: () => starts };
}

it('shares startup between overlapping operations and closes once on shutdown', async () => {
    const { compiler, fakes, starts } = fakeProcesses();
    try {
        const values = await Promise.all([compiler.useFailingFast(async c => c), compiler.useWithRestart(async c => c)]);
        assert.equal(starts(), 1);
        assert.ok(values.every(c => c === fakes[0].compiler));
    } finally { await compiler.shutdown(); }
    assert.equal(fakes[0].closes(), 1);
});

it('keeps no exit listener of a finished operation', async () => {
    const { compiler, fakes } = fakeProcesses();
    try {
        for (let i = 0; i < 20; i++) await compiler.useWithRestart(async () => i);
        assert.equal(getEventListeners(fakes[0].compiler.exitSignal, 'abort').length, 1, "only the compiler's own listener stays");
    } finally { await compiler.shutdown(); }
});

it('holds the slot of a failed startup instead of retrying it at once', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { compiler, starts } = fakeProcesses(log, new Set([0, 1]));
    try {
        await assert.rejects(compiler.useWithRestart(async () => 1), /startup failed/);
        assert.equal(starts(), 1, 'a failed startup is not retried');
        await assert.rejects(compiler.useWithRestart(async () => 2), /startup failed/);
        assert.equal(starts(), 2, 'one slot is left for the next request');
        await assert.rejects(compiler.useWithRestart(async () => 3), /restarting/);
        assert.equal(starts(), 2, 'both slots are held');
        t.mock.timers.tick(3000);
        assert.equal(await compiler.useWithRestart(async () => 4), 4);
        assert.equal(starts(), 3);
    } finally { t.mock.timers.reset(); await compiler.shutdown(); }
});

it('rejects pending work when its compiler exits', async () => {
    const { compiler, fakes } = fakeProcesses();
    try {
        const work = compiler.useFailingFast(async () => {
            fakes[0].exit();
            return new Promise<never>(() => {});
        });
        await assert.rejects(work, /compiler process stopped/);
    } finally { await compiler.shutdown(); }
});

it('retries once on a new process, which overlapping failures share, and lets the old process finish its other work', async () => {
    const { compiler, fakes } = fakeProcesses();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const other = compiler.useFailingFast(async () => {
        entered();
        await new Promise<void>(resolve => { release = resolve; });
        return 42;
    });
    const failOnFirstProcess = (value: string) => compiler.useWithRestart(async c => {
        if (c === fakes[0].compiler) throw new Error('failed');
        return value;
    });
    try {
        await ready;
        assert.deepEqual(await Promise.all([failOnFirstProcess('one'), failOnFirstProcess('two')]), ['one', 'two']);
        assert.equal(fakes.length, 2, 'overlapping failures share one replacement');
        assert.equal(fakes[0].closes(), 0, 'old work still owns the old process');
        release();
        assert.equal(await other, 42);
        await settle();
        assert.equal(fakes[0].closes(), 1);
    } finally { release?.(); await compiler.shutdown(); }
    assert.equal(fakes[1].closes(), 1);
});

it('closes a failed process whose other work is still running after the close timeout', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { compiler, fakes } = fakeProcesses();
    try {
        const other = compiler.useFailingFast(() => new Promise<never>(() => {}));
        await assert.rejects(compiler.useFailingFast(async () => { throw new Error('failed'); }), /failed/);
        assert.equal(fakes[0].closes(), 0);
        t.mock.timers.tick(2000);
        await assert.rejects(other, /compiler process stopped/);
        assert.equal(fakes[0].closes(), 1);
    } finally { t.mock.timers.reset(); await compiler.shutdown(); }
});

it('does not retry a failing-fast operation, but still replaces its process', async () => {
    const { compiler, fakes } = fakeProcesses();
    let calls = 0;
    try {
        await assert.rejects(compiler.useFailingFast(async () => { calls++; throw new Error('failed'); }), /failed/);
        assert.equal(calls, 1);
        await settle();
        assert.equal(fakes[0].closes(), 1);
        assert.equal(await compiler.useFailingFast(async c => c), fakes[1].compiler);
    } finally { await compiler.shutdown(); }
});

it('refuses a third process while two have not exited, and starts one once a process has exited', async () => {
    const { compiler, fakes } = fakeProcesses();
    const failing = new Set<TypeScriptCompiler>();
    // The first two processes do not exit when closed, like a process that ignores the request to close.
    const lingering = (index: number) => { fakes[index].compiler.close = async () => {}; failing.add(fakes[index].compiler); };
    try {
        await compiler.useFailingFast(async () => {});
        lingering(0);
        await compiler.useWithRestart(async c => { if (failing.has(c)) throw new Error('failed'); });
        assert.equal(fakes.length, 2);
        lingering(1);
        await assert.rejects(compiler.useWithRestart(async c => { if (failing.has(c)) throw new Error('failed'); }), /restarting/);
        assert.equal(fakes.length, 2);
        fakes[0].exit();
        await settle();
        assert.equal(await compiler.useWithRestart(async c => c), fakes[2].compiler);
    } finally { await compiler.shutdown(); }
});

it('starts a new process for the next operation after the process exits by itself', async () => {
    const warnings: string[] = [];
    const { compiler, fakes } = fakeProcesses({ info() {}, warn: message => { warnings.push(message); } });
    compiler.registerSettings('config', { keepAlive: true, idleTimeoutSeconds: 30 });
    try {
        assert.equal(await compiler.useFailingFast(async c => c), fakes[0].compiler);
        fakes[0].exit();
        await settle();
        assert.equal(await compiler.useFailingFast(async c => c), fakes[1].compiler);
        assert.deepEqual(warnings, ['TypeScript compiler process stopped unexpectedly']);
    } finally { await compiler.shutdown(); }
    assert.equal(fakes.length, 2);
});

it('waits for the compiler process to exit when closing, and kills one that hangs', async () => {
    const [responsive, hanging] = await Promise.all([startTypeScriptCompiler(process.cwd()), startTypeScriptCompiler(process.cwd())]);
    const hangingProcess = (hanging.api as any).client.process;
    hangingProcess.kill('SIGSTOP');
    await Promise.all([responsive.close(), hanging.close()]);
    assert.equal(responsive.exitSignal.aborted, true);
    assert.equal(hangingProcess.signalCode, 'SIGKILL');
});
