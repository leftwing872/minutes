import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AuthProvider, useAuth } from "react-oidc-context";
import { WebStorageStateStore } from "oidc-client-ts";
import { setTokenGetter } from "./api";

/** 배포 시 CDK 가 S3 에 쓰는 /config.json. 없으면(로컬 dev) 인증 없이 동작 */
export type AppConfig = {
  region?: string; userPoolId?: string; clientId?: string; cognitoAuthority?: string; cognitoDomain?: string; redirectUri?: string;
  /** 실시간 전사용 Cognito Identity Pool (없으면 기능 숨김) */
  identityPoolId?: string;
};

let appConfig: AppConfig = {};
export const getAppConfig = () => appConfig;

export async function loadConfig(): Promise<AppConfig> {
  try {
    const r = await fetch("/config.json", { cache: "no-store" });
    if (!r.ok || !(r.headers.get("content-type") ?? "").includes("json")) return {};
    appConfig = (await r.json()) as AppConfig;
    return appConfig;
  } catch { return {}; }
}

export type AuthState = {
  enabled: boolean;
  status: "loading" | "anonymous" | "authenticated" | "error";
  error?: string;
  email?: string;
  accessToken?: string;
  signin: () => void;
  signout: () => void;
};
const Ctx = createContext<AuthState>({ enabled: false, status: "authenticated", signin: () => {}, signout: () => {} });
export const useAppAuth = () => useContext(Ctx);

export function AuthGate({ config, children }: { config: AppConfig; children: ReactNode }) {
  if (!config.cognitoAuthority || !config.clientId) return <>{children}</>;
  const redirect = config.redirectUri ?? window.location.origin + "/";
  return (
    <AuthProvider
      authority={config.cognitoAuthority}
      client_id={config.clientId}
      redirect_uri={redirect}
      post_logout_redirect_uri={redirect}
      response_type="code"
      scope="openid email profile"
      automaticSilentRenew
      userStore={new WebStorageStateStore({ store: window.localStorage })}
      onSigninCallback={() => window.history.replaceState({}, document.title, window.location.pathname)}>
      <CognitoBridge config={config}>{children}</CognitoBridge>
    </AuthProvider>
  );
}

function CognitoBridge({ config, children }: { config: AppConfig; children: ReactNode }) {
  const auth = useAuth();
  // 자식(App)의 effect 가 부모 effect 보다 먼저 실행되므로 렌더 중에 즉시 등록한다
  setTokenGetter(() => auth.user?.id_token);

  // 저장된 세션이 만료(id_token 1시간)됐어도 refresh_token(30일) 이 남아 있으면 로그인 화면 대신 조용히 갱신한다.
  // react-oidc-context 는 만료된 사용자를 anonymous 로만 보고 자동 갱신 타이머를 걸지 않으므로 여기서 한 번 직접 호출.
  const triedRenew = useRef(false);
  const [renewing, setRenewing] = useState(false);
  const [renewFailed, setRenewFailed] = useState(false);
  useEffect(() => {
    if (auth.isLoading || auth.isAuthenticated || auth.activeNavigator || triedRenew.current) return;
    if (!auth.user?.refresh_token) return;
    triedRenew.current = true;
    setRenewing(true);
    auth.signinSilent()
      .catch((e: unknown) => { console.warn("[auth] refresh_token 갱신 실패, 로그인 필요:", e); setRenewFailed(true); })
      .finally(() => setRenewing(false));
  }, [auth]);

  const state: AuthState = {
    enabled: true,
    // 조용한 갱신 실패(refresh_token 만료 등)는 오류가 아니라 평범한 로그인 화면으로
    status: auth.isLoading || renewing ? "loading" : auth.isAuthenticated ? "authenticated" : auth.error && !renewFailed ? "error" : "anonymous",
    error: auth.error?.message,
    email: auth.user?.profile.email,
    accessToken: auth.user?.access_token,
    signin: () => auth.signinRedirect(),
    signout: () => {
      auth.removeUser();
      const redirect = encodeURIComponent(config.redirectUri ?? window.location.origin + "/");
      window.location.href = `${config.cognitoDomain}/logout?client_id=${config.clientId}&logout_uri=${redirect}`;
    },
  };
  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}
