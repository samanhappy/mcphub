import { printTable } from '../../src/cli/output.js';

const capture = (run: () => void): string => {
  const write = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    run();
    return write.mock.calls.map(([chunk]) => String(chunk)).join('');
  } finally {
    write.mockRestore();
  }
};

describe('printTable', () => {
  it('keeps a row on one line when a cell contains line breaks', () => {
    const output = capture(() =>
      printTable(
        [
          {
            tool: 'calc-add',
            description: 'Add two numbers.\n\n    Args:\n        a: first number\r\n',
          },
          { tool: 'calc-sub', description: 'Subtract b from a.' },
        ],
        ['tool', 'description'],
      ),
    );

    // Header, separator and one line per row.
    const lines = output.replace(/\n$/, '').split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[2]).toBe('calc-add  Add two numbers. Args: a: first number');
    expect(lines[3].trimEnd()).toBe('calc-sub  Subtract b from a.');
    // Columns are sized by the text that is printed.
    expect(lines[3]).toHaveLength(lines[2].length);
  });
});
