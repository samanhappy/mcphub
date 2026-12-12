import { validatePasswordStrength as validateBackend } from '../../src/utils/passwordValidation';
import { validatePasswordStrength as validateFrontend } from '../../frontend/src/utils/passwordValidation';

// Every printable ASCII character that is neither a letter, a digit nor a space.
const ASCII_PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.split('');

describe.each([
  ['backend', validateBackend],
  ['frontend', validateFrontend],
])('validatePasswordStrength (%s)', (_side, validate) => {
  it.each(ASCII_PUNCTUATION)('accepts %s as the special character', (char) => {
    expect(validate(`Passw0rd${char}`)).toEqual({ isValid: true, errors: [] });
  });

  it('requires a special character', () => {
    const result = validate('Passw0rdPassw0rd');
    expect(result.isValid).toBe(false);
    expect(result.errors).toHaveLength(1);
  });

  it('does not count a space as a special character', () => {
    expect(validate('Passw0rd Passw0rd').isValid).toBe(false);
  });
});

describe('validatePasswordStrength frontend/backend parity', () => {
  it('reports the same failures on both sides', () => {
    const samples = [
      '',
      'short1!',
      'nodigits!!',
      '12345678!',
      'Passw0rd~',
      'Passw0rd`',
      'Passw0rd',
    ];
    for (const sample of samples) {
      expect(validateFrontend(sample).errors.length).toBe(validateBackend(sample).errors.length);
    }
  });
});
