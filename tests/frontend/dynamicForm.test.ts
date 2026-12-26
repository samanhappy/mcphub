import React from 'react';
import type { ToolInputSchema } from '../../frontend/src/types';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('../../frontend/src/components/ui/ToggleGroup', () => ({ Switch: () => null }));
jest.mock('../../frontend/src/components/ui/Select', () => ({ Select: () => null }));

import DynamicForm from '../../frontend/src/components/ui/DynamicForm';

type Element = React.ReactElement<Record<string, unknown>>;

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function mountForm(schema: ToolInputSchema) {
  const states: unknown[] = [];
  const onSubmit = jest.fn();
  let slot = 0;
  let mounted = false;

  jest.spyOn(React, 'useState').mockImplementation((initial?: unknown) => {
    const index = slot++;
    if (!(index in states)) states[index] = initial;
    const setter = (next: unknown) => {
      states[index] =
        typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[index]) : next;
    };
    return [states[index], setter] as never;
  });
  jest.spyOn(React, 'useMemo').mockImplementation((factory) => factory());
  jest.spyOn(React, 'useEffect').mockImplementation((effect) => {
    if (!mounted) effect();
  });

  const render = () => {
    slot = 0;
    const tree = elements(DynamicForm({ schema, onSubmit, onCancel: jest.fn() }));
    mounted = true;
    return tree;
  };
  render();

  const trySubmit = () => {
    const form = render().find((node) => node.type === 'form')!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault: jest.fn() });
  };

  return {
    texts: () => render().flatMap((node) => node.props.children),
    textInputs: () => render().filter((node) => node.props.type === 'text'),
    numberInputs: () => render().filter((node) => node.props.type === 'number'),
    textarea: () => render().find((node) => node.type === 'textarea')!,
    click: (label: string) => {
      const button = render().find((node) => node.props.children === label)!;
      (button.props.onClick as () => void)();
    },
    trySubmit,
    submit: () => {
      trySubmit();
      expect(onSubmit).toHaveBeenCalledTimes(1);
      return onSubmit.mock.calls[0][0];
    },
  };
}

const type = (input: Element, value: string) =>
  (input.props.onChange as (event: unknown) => void)({ target: { value } });

afterEach(() => jest.restoreAllMocks());

describe('DynamicForm numbers', () => {
  it.each(['integer', 'number'])('starts an optional %s blank and submits it as null', (numeric) => {
    const form = mountForm({
      type: 'object',
      properties: { open: { type: 'boolean' }, page: { type: numeric } },
      required: ['open'],
    });

    expect(form.numberInputs()[0].props.value).toBe('');
    expect(form.submit()).toEqual({ open: false, page: null });
  });

  it('does not send an optional number of a nested object left untouched', () => {
    const form = mountForm({
      type: 'object',
      properties: { paging: { type: 'object', properties: { page: { type: 'integer' } } } },
    });

    expect(form.submit()).toEqual({ paging: {} });
  });

  it('lists an optional number in JSON mode', () => {
    const form = mountForm({ type: 'object', properties: { page: { type: 'integer' } } });

    form.click('tool.jsonMode');

    expect(JSON.parse(form.textarea().props.value as string)).toEqual({ page: null });
  });

  it.each([0, 3])('sends an optional number set to %d', (value) => {
    const form = mountForm({ type: 'object', properties: { page: { type: 'integer' } } });

    type(form.numberInputs()[0], String(value));

    expect(form.submit()).toEqual({ page: value });
  });

  it('opens and submits a nested object whose schema has required as a boolean', () => {
    const paging = { type: 'object', required: true, properties: { page: { type: 'integer' } } };
    const form = mountForm({ type: 'object', properties: { paging } });

    expect(form.numberInputs()[0].props.value).toBe('');
    expect(form.submit()).toEqual({ paging: {} });
  });

  it('starts required numbers at 0 and the others at their schema default', () => {
    const form = mountForm({
      type: 'object',
      properties: {
        id: { type: 'integer' },
        page: { type: 'integer', default: 1 },
        offset: { type: 'integer', default: 0 },
      },
      required: ['id'],
    });

    expect(form.submit()).toEqual({ id: 0, page: 1, offset: 0 });
  });
});

describe('DynamicForm blank fields of an object', () => {
  const filter = {
    type: 'object',
    properties: {
      page: { type: 'integer' },
      state: { type: 'string', enum: ['open', 'closed'] },
      sort: { type: 'string', enum: ['', 'date'] },
      note: { type: 'string' },
      labels: { type: 'array', items: { type: 'string' } },
    },
  };
  const rest = { sort: '', note: '', labels: [] };

  it('does not send a number or a choice left untouched', () => {
    const form = mountForm({ type: 'object', properties: { filter } });

    expect(form.submit()).toEqual({ filter: rest });
  });

  it.each([
    ['2', '', {}],
    ['2', '0', { page: 0 }],
  ])('sends the right number after typing %j and then %j', (first, second, sent) => {
    const form = mountForm({ type: 'object', properties: { filter } });

    type(form.numberInputs()[0], first);
    type(form.numberInputs()[0], second);

    expect(form.submit()).toEqual({ filter: { ...rest, ...sent } });
  });

  it('keeps a list item whose number was typed and cleared', () => {
    const item = { type: 'object', properties: { quantity: { type: 'integer' } } };
    const form = mountForm({
      type: 'object',
      properties: { items: { type: 'array', items: item } },
    });

    form.click('tool.addItem');
    type(form.numberInputs()[0], '2');
    type(form.numberInputs()[0], '');

    expect(form.submit()).toEqual({ items: [{}] });
  });

  it('starts a number that its own object requires at 0', () => {
    const paging = { ...filter, properties: { page: { type: 'integer' } }, required: ['page'] };
    const form = mountForm({ type: 'object', properties: { paging } });

    expect(form.submit()).toEqual({ paging: { page: 0 } });
  });

  it.each([{ filter: { custom: '' } }, { filter: null }])(
    'keeps %j from JSON mode',
    (values) => {
      const form = mountForm({ type: 'object', properties: { filter } });

      form.click('tool.jsonMode');
      type(form.textarea(), JSON.stringify(values));
      form.click('tool.formMode');

      expect(form.submit()).toEqual(values);
    },
  );
});

describe('DynamicForm integer parsing', () => {
  it('keeps an integer written in exponent form instead of truncating it', () => {
    const form = mountForm({ type: 'object', properties: { count: { type: 'integer' } } });

    type(form.numberInputs()[0], '1e3');

    expect(form.submit()).toEqual({ count: 1000 });
  });

  it('does not turn a fractional integer field into a different integer', () => {
    const form = mountForm({
      type: 'object',
      required: ['count'],
      properties: { count: { type: 'integer' } },
    });

    type(form.numberInputs()[0], '1.5');

    expect(form.numberInputs()[0].props.value).toBe(1.5);
  });
});

describe('DynamicForm parameter names with a dot', () => {
  it('sends a list under the name that the tool declares', () => {
    const form = mountForm({
      type: 'object',
      properties: { 'user.fields': { type: 'array', items: { type: 'string' } } },
    });

    form.click('tool.addItem');
    type(form.textInputs()[0], 'created_at');

    expect(form.textInputs()[0].props.value).toBe('created_at');
    expect(form.submit()).toEqual({ 'user.fields': ['created_at'] });
  });

  it('submits a required parameter that was filled in', () => {
    const form = mountForm({
      type: 'object',
      properties: { 'page.size': { type: 'integer' }, 'filter.name': { type: 'string' } },
      required: ['filter.name'],
    });

    type(form.textInputs()[0], 'docs');
    type(form.numberInputs()[0], '20');

    expect(form.submit()).toEqual({ 'page.size': 20, 'filter.name': 'docs' });
  });

  it('shows the error of an empty required parameter until it is filled in', () => {
    const form = mountForm({
      type: 'object',
      properties: { 'filter.name': { type: 'string' } },
      required: ['filter.name'],
    });
    const error = 'filter.name is required';

    form.trySubmit();
    expect(form.texts()).toContain(error);

    type(form.textInputs()[0], 'docs');
    expect(form.texts()).not.toContain(error);
  });

  it('shows the error of a nested parameter on its own field', () => {
    const text = { type: 'string' };
    const form = mountForm({
      type: 'object',
      properties: {
        user: { type: 'object', properties: { 'first.name': text }, required: ['first.name'] },
        'user.first.name': text,
      },
    });
    const errors = () => form.texts().filter((shown) => shown === 'first.name is required');

    form.trySubmit();
    expect(errors()).toHaveLength(1);

    type(form.textInputs()[1], 'outer');
    expect(errors()).toHaveLength(1);

    type(form.textInputs()[0], 'inner');
    expect(errors()).toHaveLength(0);
    expect(form.submit()).toEqual({
      user: { 'first.name': 'inner' },
      'user.first.name': 'outer',
    });
  });

  it('keeps names apart that differ only in a dot, a tilde or the nesting', () => {
    const text = { type: 'string' };
    const form = mountForm({
      type: 'object',
      properties: {
        user: { type: 'object', properties: { name: text, 'first.name': text } },
        'user.name': text,
        'user~1name': text,
        'user~name': text,
      },
    });

    form.textInputs().forEach((_input, index) => type(form.textInputs()[index], `${index}`));

    expect(form.submit()).toEqual({
      user: { name: '0', 'first.name': '1' },
      'user.name': '2',
      'user~1name': '3',
      'user~name': '4',
    });
  });

  it('shows a value typed in JSON mode', () => {
    const form = mountForm({ type: 'object', properties: { 'filter.name': { type: 'string' } } });

    form.click('tool.jsonMode');
    type(form.textarea(), '{"filter.name":"docs"}');
    form.click('tool.formMode');

    expect(form.textInputs()[0].props.value).toBe('docs');
  });
});
