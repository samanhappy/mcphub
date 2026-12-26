import { compareRevisionFiles, createLatestRequest } from '../../frontend/src/utils/skillRevision';

const file = (path: string, digest: string) => ({ path, digest: `sha256:${digest}` });

describe('compareRevisionFiles', () => {
  it('marks changed and missing files and lists files added since', () => {
    const { changes, added } = compareRevisionFiles(
      [file('SKILL.md', 'old'), file('references/rollback.md', 'r'), file('same.txt', 's')],
      [file('SKILL.md', 'new'), file('same.txt', 's'), file('scripts/verify.sh', 'v')],
    );
    expect([...changes]).toEqual([
      ['SKILL.md', 'changed'],
      ['references/rollback.md', 'notCurrent'],
    ]);
    expect(added).toEqual(['scripts/verify.sh']);
  });

  it('leaves unchanged files unmarked when they are named like Object.prototype members', () => {
    const names = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'docs/valueOf'];
    const files = names.map((name) => file(name, name));
    const { changes, added } = compareRevisionFiles(files, files);
    expect(changes.size).toBe(0);
    for (const name of names) expect(changes.has(name)).toBe(false);
    expect(added).toEqual([]);

    // The same names are still reported when they do differ.
    const compared = compareRevisionFiles(
      [file('constructor', 'old'), file('__proto__', 'p')],
      [file('constructor', 'new'), file('toString', 't')],
    );
    expect([...compared.changes]).toEqual([
      ['constructor', 'changed'],
      ['__proto__', 'notCurrent'],
    ]);
    expect(compared.added).toEqual(['toString']);
  });
});

describe('createLatestRequest', () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  // Mirrors how the Skill page opens a revision: apply the response only while it is wanted.
  const viewer = () => {
    const requests = createLatestRequest();
    const shown: number[] = [];
    const open = async (response: Promise<number>) => {
      const isLatest = requests.start();
      const revision = await response;
      if (isLatest()) shown.push(revision);
    };
    return { requests, shown, open };
  };

  it('ignores a response that arrives after a later selection', async () => {
    const { shown, open } = viewer();
    const first = deferred<number>();
    const second = deferred<number>();
    const opened = [open(first.promise), open(second.promise)];

    second.resolve(2);
    await opened[1];
    expect(shown).toEqual([2]);
    // The first response arrives last and must not replace the second preview.
    first.resolve(1);
    await opened[0];
    expect(shown).toEqual([2]);
  });

  it('applies responses that arrive in order and the only pending one', async () => {
    const { shown, open } = viewer();
    await open(Promise.resolve(1));
    await open(Promise.resolve(2));
    expect(shown).toEqual([1, 2]);
  });

  it('ignores a pending response once the request is cancelled', async () => {
    const { requests, shown, open } = viewer();
    const pending = deferred<number>();
    const opened = open(pending.promise);
    requests.cancel(); // the dialog was dismissed
    pending.resolve(1);
    await opened;
    expect(shown).toEqual([]);

    await open(Promise.resolve(3));
    expect(shown).toEqual([3]);
  });
});
