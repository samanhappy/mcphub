// External identity providers may supply opaque subjects containing slashes.
export function isAddressableUsername(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    !/^\.\.?$/.test(value.trim()) &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}

export function isValidLocalUsername(value: unknown): value is string {
  return isAddressableUsername(value) && !/[/?#\\]/.test(value);
}
