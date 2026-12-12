import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { TypeCheckFixture } from './support/TypeCheckFixture';

describe('a package that ships TypeScript sources instead of declarations', () => {
    const fixture = new TypeCheckFixture();
    after(async () => { await fixture.dispose(); });

    it('is typed at deploy', async () => {
        fixture.addNode({
            id: 'n1',
            code: 'import * as metrics from "@scope/srclib/metrics.mjs";\nconst n: number = metrics.measure({ scale: 2 });\nmetrics.measure({ scale: "x" });\n',
        });
        await fixture.check();
        assert.match(fixture.warningsOf('n1'), /found 1 problem[\s\S]*\[Code 3:\d+\] TS2322/);
    });
});
