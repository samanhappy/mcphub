import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUserData } from '@/hooks/useUserData';
import { Switch } from '@/components/ui/ToggleGroup';
import { Select } from '@/components/ui/Select';
import { useRoleControl } from '@/roles/useRoleControl';
import { User, UserUpdateData } from '@/types';
import {
  validatePasswordStrength,
  mapBackendPasswordErrors,
} from '../utils/passwordValidation';

interface EditUserFormProps {
  user: User;
  onEdit: () => void;
  onCancel: () => void;
}

const EditUserForm = ({ user, onEdit, onCancel }: EditUserFormProps) => {
  const { t } = useTranslation();
  const { updateUser } = useUserData();
  const {
    state: roleState,
    selectedRole,
    rolePayload,
    selectRole,
  } = useRoleControl(user);
  const [error, setError] = useState<string | null>(null);
  const [passwordErrors, setPasswordErrors] = useState<string[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [formData, setFormData] = useState({
    allowStdioInstall: Boolean(user.allowStdioInstall),
    email: user.email || '',
    userGroups: (user.userGroups || []).join(', '),
    newPassword: '',
    confirmPassword: '',
  });
  const [stdioRiskConfirmed, setStdioRiskConfirmed] = useState(false);

  const roleIsAdministrator = Boolean(selectedRole?.isAdministrator);

  const isGrantingStdio =
    !user.allowStdioInstall && !roleIsAdministrator && formData.allowStdioInstall;
  const isRevokingStdio =
    Boolean(user.allowStdioInstall) && !roleIsAdministrator && !formData.allowStdioInstall;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setPasswordErrors([]);

    if (isGrantingStdio && !stdioRiskConfirmed) {
      setError(t('users.allowStdioInstallConfirmRequired'));
      return;
    }

    // Validate passwords match if changing password
    if (formData.newPassword && formData.newPassword !== formData.confirmPassword) {
      setError(t('users.passwordMismatch'));
      return;
    }

    if (formData.newPassword) {
      const validation = validatePasswordStrength(formData.newPassword);
      if (!validation.isValid) {
        setError(t('auth.passwordStrengthError'));
        setPasswordErrors(validation.errors.map((key) => t(`auth.${key}`)));
        return;
      }
    }

    setIsSubmitting(true);

    try {
      // The role fields come from the active provider and travel in this same
      // request, so a role change costs no extra call.
      const updateData: UserUpdateData & Record<string, unknown> = {
        allowStdioInstall: formData.allowStdioInstall,
        email: formData.email,
        userGroups: [
          ...new Set(
            formData.userGroups
              .split(',')
              .map((name) => name.trim())
              .filter(Boolean),
          ),
        ],
        ...(rolePayload ?? {}),
      };

      if (formData.newPassword) {
        updateData.newPassword = formData.newPassword;
      }

      const result = await updateUser(user.username, updateData);
      if (!result?.success) {
        if (result?.errors?.length) {
          setError(result.message || t('auth.passwordStrengthError'));
          setPasswordErrors(mapBackendPasswordErrors(result.errors).map((key) => t(key)));
        } else {
          setError(result?.message || t('users.updateError'));
        }
        return;
      }

      onEdit();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('users.updateError'));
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
          <h2 className="text-xl font-bold text-gray-900 mb-6">
            {t('users.edit')} - <span className="text-blue-600">{user.username}</span>
          </h2>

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
              {roleState.status === 'unavailable' && (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                  {t('users.roleUnavailable')}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-start gap-3">
                <div className="pt-0.5">
                  <Switch
                    id="allowStdioInstall"
                    size="compact"
                    checked={roleIsAdministrator || formData.allowStdioInstall}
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

              {isGrantingStdio && (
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

              {isRevokingStdio && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  {t('users.allowStdioInstallRevokeNotice')}
                </p>
              )}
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
                value={formData.email}
                onChange={handleInputChange}
                placeholder={t('users.emailPlaceholder')}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent form-input transition-all duration-200"
                disabled={isSubmitting}
              />
            </div>

            <div>
              <label htmlFor="userGroups" className="block text-sm font-medium text-gray-700 mb-1">
                {t('users.userGroups')}
              </label>
              <input
                id="userGroups"
                name="userGroups"
                autoComplete="off"
                value={formData.userGroups}
                onChange={handleInputChange}
                disabled={isSubmitting}
                className="hub-input"
              />
              <p className="text-xs text-gray-500 mt-1">{t('users.userGroupsHint')}</p>
            </div>

            <div className="border-t border-gray-100 dark:border-gray-700 pt-4 mt-2">
              <p className="text-xs text-gray-500 uppercase font-semibold tracking-wider mb-3">
                {t('users.changePassword')}
              </p>

              <div className="space-y-4">
                <div>
                  <label
                    htmlFor="newPassword"
                    className="block text-sm font-medium text-gray-700 mb-1"
                  >
                    {t('users.newPassword')}
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    id="newPassword"
                    name="newPassword"
                    value={formData.newPassword}
                    onChange={handleInputChange}
                    placeholder={t('users.newPasswordPlaceholder')}
                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent form-input transition-all duration-200"
                    disabled={isSubmitting}
                    minLength={8}
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {t('auth.passwordStrengthHint')}
                  </p>
                </div>

                {formData.newPassword && (
                  <div className="animate-fadeIn">
                    <label
                      htmlFor="confirmPassword"
                      className="block text-sm font-medium text-gray-700 mb-1"
                    >
                      {t('users.confirmPassword')}
                    </label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      id="confirmPassword"
                      name="confirmPassword"
                      value={formData.confirmPassword}
                      onChange={handleInputChange}
                      placeholder={t('users.confirmPasswordPlaceholder')}
                      className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent form-input transition-all duration-200"
                      disabled={isSubmitting}
                      minLength={8}
                    />
                  </div>
                )}
              </div>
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
              disabled={isSubmitting || (isGrantingStdio && !stdioRiskConfirmed)}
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
              {isSubmitting ? t('common.updating') : t('users.update')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default EditUserForm;
