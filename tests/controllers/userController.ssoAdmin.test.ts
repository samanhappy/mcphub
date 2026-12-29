import { Request, Response } from 'express';

const mockDeleteUser = jest.fn();

jest.mock('../../src/services/userService.js', () => {
  class UserAdminConflict extends Error {}
  return {
    UserAdminConflict,
    deleteUser: (...args: unknown[]) => mockDeleteUser(...args),
    getAllUsers: jest.fn(),
    getUserByUsername: jest.fn(),
    createNewUser: jest.fn(),
    updateUser: jest.fn(),
    getUserCount: jest.fn(),
    getAdminCount: jest.fn(),
    checkReservedUsername: jest.fn(() => null),
  };
});

import { deleteExistingUser } from '../../src/controllers/userController.js';
import { UserAdminConflict } from '../../src/services/userService.js';

const makeRes = () =>
  ({
    json: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
  }) as unknown as Response;

describe('deleteExistingUser', () => {
  it('answers 409 with the guard message when the delete would remove a protected admin', async () => {
    const message =
      'Cannot remove the last administrator who can sign in with SSO while password login is disabled';
    mockDeleteUser.mockRejectedValue(new UserAdminConflict(message));
    const res = makeRes();

    await deleteExistingUser(
      {
        params: { username: 'alice' },
        user: { username: 'admin', isAdmin: true },
      } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ success: false, message });
  });
});
