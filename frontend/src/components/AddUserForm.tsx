import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUserData } from '@/hooks/useUserData';
import { Switch } from '@/components/ui/ToggleGroup';
import { Select } from '@/components/ui/Select';
import { useRoleControl } from '@/roles/useRoleControl';
import { UserFormData } from '@/types';
import {
  validatePasswordStrength,
  mapBackendPasswordErrors,
} from '../utils/passwordValidation';

interface AddUserFormProps {
  onAdd: () => void;
  onCancel: () => void;
}

const AddUserForm = ({ onAdd, onCancel }: AddUserFormProps) => {
  const { t } = useTranslation();
  const { createUser } = useUserData();
  const { state: roleState, selectedRole, rolePayload, selectRole } = useRoleControl();
  const [error, setError] = useState<string | null>(null);
  const [passwordErrors, setPasswordErrors] = useState<string[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [formData, setFormData] = useState<UserFormData>({
    username: '',
    password: '',
    allowStdioInstall: false,
    email: '',
  });
  const [stdioRiskConfirmed, setStdioRiskConfirmed] = useState(false);

  const roleIsAdministrator = Boolean(selectedRole?.isAdministrator);
  const requiresStdioConfirmation = !roleIsAdministrator && Boolean(formData.allowStdioInstall);
  const roleUnavailable = roleState.status === 'unavailable';
  // A user must never be created without a role the operator could see, so a
  // missing role payload blocks creation instead of guessing.
  const roleMissing = rolePayload === null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setPasswordErrors([]);

    if (!formData.username.trim()) {
      setError(t('users.usernameRequired'));
      return;
    }

    if (!formData.password.trim()) {
      setError(t('users.passwordRequired'));
      return;
    }

    if (roleMissing) {
      setError(roleUnavailable ? t('users.roleUnavailable') : t('users.roleSelectPlaceholder'));
      return;
    }

    if (requiresStdioConfirmation && !stdioRiskConfirmed) {
      setError(t('users.allowStdioInstallConfirmRequired'));
      return;
    }

    const validation = validatePasswordStrength(formData.password);
    if (!validation.isValid) {
      setError(t('auth.passwordStrengthError'));
      setPasswordErrors(validation.errors.map((key) => t(`auth.${key}`)));
      return;
    }

    setIsSubmitting(true);

    try {
      // The role fields come from the active provider and travel in this same
      // request, so creating a user with a role costs no extra call.
      const result = await createUser({ ...formData, ...rolePayload });
      if (!result?.success) {
        if (result?.errors?.length) {
          setError(result.message || t('auth.passwordStrengthError'));
          setPasswordErrors(mapBackendPasswordErrors(result.errors).map((key) => t(key)));
        } else {
          setError(result?.message || t('users.createError'));
        }
        return;
      }

      onAdd();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('users.createError'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value, type, checked } = e.target;
    setFormData((prev) => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value,
    }));
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-gray-800 p-8 rounded-xl shadow-2xl max-w-md w-full mx-4 border border-gray-100 dark:border-gray-700">
        <form onSubmit={handleSubmit}>
          <h2 className="text-xl font-bold text-gray-900 mb-6">{t('users.addNew')}</h2>

          {error && (
            <div className="bg-red-50 border-l-4 border-red-500 text-red-700 p-4 mb-6 rounded-md">
              <p className="text-sm font-medium">{error}</p>
              {passwordErrors.length > 0 && (
                <ul className="list-disc list-inside mt-2 space-y-1 text-sm">
                  {passwordErrors.map((message) => (
                    <li key={message}>{message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="space-y-5">
            <div>
              <label htmlFor="username" className="block text-sm font-medium text-gray-700 mb-1">
                {t('users.username')} <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                id="username"
                name="username"
                autoComplete="off"
                value={formData.username}
                onChange={handleInputChange}
                placeholder={t('users.usernamePlaceholder')}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent form-input transition-all duration-200"
                required
                disabled={isSubmitting}
              />
            </div>

            <div>
              <label htmlFor="email" className="block text-sm font-medium text-gray-700 mb-1">
                {t('users.email')}
              </label>
              <input
                type="email"
                id="email"
                name="email"
                autoComplete="off"
                value={formData.email || ''}
                onChange={handleInputChange}
                placeholder={t('users.emailPlaceholder')}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent form-input transition-all duration-200"
                disabled={isSubmitting}
              />
            </div>

            <div>
              <label htmlFor="password" className="block text-sm font-medium text-gray-700 mb-1">
                {t('users.password')} <span className="text-red-500">*</span>
              </label>
              <input
                type="password"
                autoComplete="new-password"
                id="password"
                name="password"
                value={formData.password}
                onChange={handleInputChange}
                placeholder={t('users.passwordPlaceholder')}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent form-input transition-all duration-200"
                required
                disabled={isSubmitting}
                minLength={8}
              />
              <p className="mt-1 text-xs text-gray-500">
                {t('auth.passwordStrengthHint')}
              </p>
            </div>

            <div>
              <label htmlFor="role" className="block text-sm font-medium text-gray-700 mb-1">
                {t('users.role')}
              </label>
              <Select
                id="role"
                className="w-full"
                value={roleState.status === 'ready' ? (roleState.selectedRoleId ?? '') : ''}
                onChange={(nextValue) => selectRole(nextValue)}
                disabled={isSubmitting || roleState.status !== 'ready'}
                options={[
                  ...(roleState.status === 'ready' && roleState.selectedRoleId === null
                    ? [{ value: '', label: t('users.roleSelectPlaceholder'), disabled: true }]
                    : []),
                  ...(roleState.status === 'ready'
                    ? roleState.roles.map((role) => ({
                        value: role.id,
                        label: role.labelKey ? t(role.labelKey) : role.name,
                      }))
                    : []),
                ]}
              />
              {roleUnavailable && (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                  {t('users.roleUnavailable')}
                </p>
              )}
            </div>

            <div className="space-y-2 pt-1">
              <div className="flex items-start gap-3">
                <div className="pt-0.5">
                  <Switch
                    id="allowStdioInstall"
                    size="compact"
                    checked={roleIsAdministrator || Boolean(formData.allowStdioInstall)}
                    onCheckedChange={(checked) => {
                      setFormData((prev) => ({ ...prev, allowStdioInstall: checked }));
                      if (!checked) setStdioRiskConfirmed(false);
                    }}
                    disabled={isSubmitting || roleIsAdministrator}
                    aria-describedby="allowStdioInstall-hint"
                  />
                </div>
                <div className="min-w-0">
                  <label
                    htmlFor="allowStdioInstall"
                    className="block text-sm font-medium text-gray-700 dark:text-gray-200 cursor-pointer select-none"
                  >
                    {t('users.allowStdioInstall')}
                  </label>
                  <p id="allowStdioInstall-hint" className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                    {roleIsAdministrator
                      ? t('users.allowStdioInstallAdminNote')
                      : t('users.allowStdioInstallHint')}
                  </p>
                </div>
              </div>

              {requiresStdioConfirmation && (
                <div className="rounded-lg border border-amber-300 bg-amber-50/80 dark:border-amber-700/70 dark:bg-amber-950/30 p-3 space-y-2">
                  <p className="text-xs text-amber-900 dark:text-amber-200">
                    {t('users.allowStdioInstallWarning')}
                  </p>
                  <label className="flex items-start gap-2 text-xs font-medium text-amber-950 dark:text-amber-100 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={stdioRiskConfirmed}
                      onChange={(e) => setStdioRiskConfirmed(e.target.checked)}
                      disabled={isSubmitting}
                      className="mt-0.5 rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                    />
                    <span>{t('users.allowStdioInstallConfirm')}</span>
                  </label>
                </div>
              )}
            </div>
          </div>

          <div className="flex justify-end space-x-2 mt-6">
            <button
              type="button"
              onClick={onCancel}
              className="hub-btn"
              disabled={isSubmitting}
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              className="hub-btn primary"
              disabled={
                isSubmitting || roleMissing || (requiresStdioConfirmation && !stdioRiskConfirmed)
              }
            >
              {isSubmitting && (
                <svg
                  className="animate-spin -ml-1 mr-2 h-4 w-4 text-white"
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  ></circle>
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                  ></path>
                </svg>
              )}
              {isSubmitting ? t('common.creating') : t('users.create')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default AddUserForm;
