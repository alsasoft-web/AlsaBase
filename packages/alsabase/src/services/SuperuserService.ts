import { BaseService } from "./BaseService";
import type {
  SuperuserAuthResponse,
  SuperuserModel,
  CommonOptions,
} from "../types";

export class SuperuserService extends BaseService {
  /**
   * Authenticates a superuser with email and password
   */
  async authWithPassword(
    email: string,
    password: string,
    options?: CommonOptions
  ): Promise<SuperuserAuthResponse> {
    const res = await this.send<SuperuserAuthResponse>(
      "/api/auth/superusers/login",
      {
        method: "POST",
        body: { email, password },
        ...options,
      }
    );

    this.client.authStore.save(res.token, res.user);
    return res;
  }

  /**
   * Checks if an initial superuser exists in the system
   */
  async hasInitialSuperuser(
    options?: CommonOptions
  ): Promise<{ hasSuperuser: boolean }> {
    return this.send<{ hasSuperuser: boolean }>(
      "/api/auth/superusers/has-initial",
      {
        method: "GET",
        ...options,
      }
    );
  }

  /**
   * Sets up the first superuser account (Only available when no superusers exist)
   */
  async setupInitialSuperuser(
    email: string,
    password: string,
    options?: CommonOptions
  ): Promise<SuperuserAuthResponse> {
    const res = await this.send<SuperuserAuthResponse>(
      "/api/auth/superusers/setup",
      {
        method: "POST",
        body: { email, password },
        ...options,
      }
    );

    this.client.authStore.save(res.token, res.user);
    return res;
  }

  /**
   * Returns current authenticated superuser profile
   */
  async getMe(options?: CommonOptions): Promise<SuperuserModel> {
    return this.send<SuperuserModel>("/api/auth/superusers/me", {
      method: "GET",
      ...options,
    });
  }

  /**
   * Refreshes superuser auth state
   */
  async authRefresh(
    options?: CommonOptions
  ): Promise<SuperuserAuthResponse> {
    const user = await this.getMe(options);
    const token = this.client.authStore.token;
    const res: SuperuserAuthResponse = {
      token,
      user,
    };
    this.client.authStore.save(token, user);
    return res;
  }

  /**
   * Registers a new superuser account (initial setup if none exist, otherwise requires superuser auth)
   */
  async register(
    email: string,
    password: string,
    options?: CommonOptions
  ): Promise<SuperuserAuthResponse> {
    const res = await this.send<SuperuserAuthResponse>(
      "/api/auth/superusers/register",
      {
        method: "POST",
        body: { email, password },
        ...options,
      }
    );

    this.client.authStore.save(res.token, res.user);
    return res;
  }

  /**
   * Requests a password reset email for superuser
   */
  async requestPasswordReset(
    email: string,
    options?: CommonOptions
  ): Promise<boolean> {
    await this.send("/api/auth/superusers/request-password-reset", {
      method: "POST",
      body: { email },
      ...options,
    });
    return true;
  }

  /**
   * Confirms a password reset with token
   */
  async confirmPasswordReset(
    token: string,
    password: string,
    _passwordConfirm?: string,
    options?: CommonOptions
  ): Promise<boolean> {
    await this.send("/api/auth/superusers/confirm-password-reset", {
      method: "POST",
      body: { token, password },
      ...options,
    });
    return true;
  }

  /**
   * Returns a list of all superusers (Superuser only)
   */
  async getFullList(options?: CommonOptions): Promise<SuperuserModel[]> {
    const res = await this.send<{ items: SuperuserModel[]; total: number }>(
      "/api/auth/superusers",
      {
        method: "GET",
        ...options,
      }
    );
    return res.items || [];
  }

  /**
   * Creates a new superuser account (Superuser only)
   */
  async create(
    data: { email: string; password: string },
    options?: CommonOptions
  ): Promise<SuperuserModel> {
    return this.send<SuperuserModel>("/api/auth/superusers", {
      method: "POST",
      body: data,
      ...options,
    });
  }

  /**
   * Updates an existing superuser account (Superuser only)
   */
  async update(
    id: string,
    data: { email?: string; password?: string },
    options?: CommonOptions
  ): Promise<SuperuserModel> {
    return this.send<SuperuserModel>(`/api/auth/superusers/${id}`, {
      method: "PATCH",
      body: data,
      ...options,
    });
  }

  /**
   * Deletes a superuser account (Superuser only)
   */
  async delete(id: string, options?: CommonOptions): Promise<boolean> {
    await this.send(`/api/auth/superusers/${id}`, {
      method: "DELETE",
      ...options,
    });
    return true;
  }
}

export type AdminService = SuperuserService;

