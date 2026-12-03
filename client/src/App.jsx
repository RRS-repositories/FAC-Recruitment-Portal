import { Suspense, lazy } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { HomePage } from '@/pages/HomePage';
import { RoleLandingPage } from '@/pages/RoleLandingPage';
import { ScrollToTop } from '@/components/layout/ScrollToTop';
import {
  SALES_APPLY_PATH,
  SALES_APPLY_REDIRECTS,
  SALES_APPLY_SEGMENT,
  SALES_PATH,
  SALES_REDIRECTS,
} from '@/features/sales/paths';
import {
  AIDEV_APPLY_PATH,
  AIDEV_APPLY_REDIRECTS,
  AIDEV_APPLY_SEGMENT,
  AIDEV_PATH,
  AIDEV_REDIRECTS,
} from '@/features/aidev/paths';
import { APPLICANTS_PATH, ROLE_APPLICANTS_BASE } from '@/features/dashboard/roleNav';

// The application flow, dashboard and booking page are each reached
// deliberately rather than browsed to, so they are split out and never weigh
// down the landing pages a candidate arrives on.
const ApplyPage = lazy(() => import('@/pages/ApplyPage'));
const DashboardPage = lazy(() => import('@/pages/DashboardPage'));
const TemplatesPage = lazy(() => import('@/pages/TemplatesPage'));
const SettingsPage = lazy(() => import('@/pages/SettingsPage'));
const CalendarPage = lazy(() => import('@/pages/CalendarPage'));
const OnboardingPage = lazy(() => import('@/pages/OnboardingPage'));
const ContractsPage = lazy(() => import('@/pages/ContractsPage'));
// The candidate's own document page, which is a different thing from the
// manager's pipeline above despite the neighbouring name: OnboardPage is
// public and tokenised, OnboardingPage sits behind /admin.
const OnboardPage = lazy(() => import('@/pages/OnboardPage'));
// The candidate's contract link. Its own chunk: it carries pdf.js.
const ContractSignPage = lazy(() => import('@/pages/ContractSignPage'));
const BookingPage = lazy(() => import('@/pages/BookingPage'));
const NotFoundPage = lazy(() => import('@/pages/NotFoundPage'));
const PrivacyPage = lazy(() => import('@/pages/PrivacyPage'));
// Sales & Customer Service (South Africa) has its own page, form and
// stylesheet, all in features/sales/ and all in this one chunk.
const SalesPage = lazy(() => import('@/features/sales/SalesPage'));
// AI Developer (India) likewise: features/aidev/, its own chunk. Both are
// built on the shared role-page kit (features/role-page/).
const AiDevPage = lazy(() => import('@/features/aidev/AiDevPage'));

/** Holds the fold while a split chunk arrives, so nothing jumps. */
function RouteFallback() {
  return <div className="min-h-[70vh]" aria-hidden="true" />;
}

const split = (Component) => (
  <Suspense fallback={<RouteFallback />}>
    <Component />
  </Suspense>
);

export default function App() {
  return (
    <>
      <ScrollToTop />
      <Routes>
        <Route path="/" element={<HomePage />} />

        {/* Each role has its own URL — the link that goes on a job board.
            Under /recruitment so the whole candidate journey sits at one path
            on the main site: /recruitment/intern and /recruitment/paralegal. */}
        {/* Before the :roleKey route, or "privacy" would be read as a role. */}
        <Route path="/recruitment/privacy" element={split(PrivacyPage)} />
        {/* Also before :roleKey and apply/:roleKey: sales has its own page.
            Its URL lives only in features/sales/paths.js; the redirects keep
            /recruitment/apply/sales (and the old address, should the URL ever
            move) from reaching the other roles' page and form. */}
        {/* The landing and the form share one SalesPage, which stays mounted
            between them (the children render nothing of their own). */}
        <Route path={SALES_PATH} element={split(SalesPage)}>
          <Route index element={null} />
          <Route path={SALES_APPLY_SEGMENT} element={null} />
        </Route>
        {SALES_REDIRECTS.map((path) => (
          <Route key={path} path={path} element={<Navigate to={SALES_PATH} replace />} />
        ))}
        {SALES_APPLY_REDIRECTS.map((path) => (
          <Route key={path} path={path} element={<Navigate to={SALES_APPLY_PATH} replace />} />
        ))}
        {/* AI Developer, the same way: its URL lives only in
            features/aidev/paths.js, and /recruitment/apply/ai-developer is
            sent to its own form rather than the generic one. */}
        <Route path={AIDEV_PATH} element={split(AiDevPage)}>
          <Route index element={null} />
          <Route path={AIDEV_APPLY_SEGMENT} element={null} />
        </Route>
        {AIDEV_REDIRECTS.map((path) => (
          <Route key={path} path={path} element={<Navigate to={AIDEV_PATH} replace />} />
        ))}
        {AIDEV_APPLY_REDIRECTS.map((path) => (
          <Route key={path} path={path} element={<Navigate to={AIDEV_APPLY_PATH} replace />} />
        ))}
        <Route path="/recruitment/:roleKey" element={<RoleLandingPage />} />
        <Route path="/recruitment/apply/:roleKey" element={split(ApplyPage)} />

        {/* Both, deliberately. Links already sent point at /book/:token, and
            a booking link that stops working is a candidate who cannot attend.
            The one in new emails follows PUBLIC_BASE_URL. */}
        <Route path="/book/:token" element={split(BookingPage)} />
        <Route path="/recruitment/book/:token" element={split(BookingPage)} />

        {/* Both, matching how booking does it. Links in the Selected email
            follow PUBLIC_BASE_URL, which must end in /recruitment, so the
            prefixed route is the one that is actually used.

            The bare path is the SPA half of a pair: in production nginx only
            serves index.html under /recruitment and /admin, so /onboard/:token
            reaches nothing there — exactly as /book/:token does not. It is
            kept so the route exists if that rule is ever widened, and so the
            path works in development, not as a fallback that rescues a link
            which lost its prefix. It would not. */}
        <Route path="/onboard/:token" element={split(OnboardPage)} />
        <Route path="/recruitment/onboard/:token" element={split(OnboardPage)} />
        <Route path="/contract/:token" element={split(ContractSignPage)} />
        <Route path="/recruitment/contract/:token" element={split(ContractSignPage)} />

        <Route path="/admin" element={split(DashboardPage)} />
        {/* The same applicants page, one role at a time — the per-role links in
            the admin menu. The page reads the role from the URL; an unknown
            one goes back to /admin. The bare prefix has no page of its own. */}
        <Route path={`${ROLE_APPLICANTS_BASE}/:roleKey`} element={split(DashboardPage)} />
        <Route path={ROLE_APPLICANTS_BASE} element={<Navigate to={APPLICANTS_PATH} replace />} />
        <Route path="/admin/templates" element={split(TemplatesPage)} />
        <Route path="/admin/calendar" element={split(CalendarPage)} />
        <Route path="/admin/onboarding" element={split(OnboardingPage)} />
        <Route path="/admin/contracts" element={split(ContractsPage)} />
        <Route path="/admin/settings" element={split(SettingsPage)} />

        {/* The shapes these pages used to have. Kept working rather than
            404ing anyone who saved a link or printed one on something.
            `/roles/:roleKey` never worked — it navigated to the literal string
            ":roleKey" and fell through to the home page. */}
        <Route path="/india" element={<Navigate to="/recruitment/intern" replace />} />
        <Route path="/south-africa" element={<Navigate to="/recruitment/paralegal" replace />} />
        <Route path="/apply/india" element={<Navigate to="/recruitment/apply/intern" replace />} />
        <Route
          path="/apply/south-africa"
          element={<Navigate to="/recruitment/apply/paralegal" replace />}
        />
        <Route path="/roles/india" element={<Navigate to="/recruitment/intern" replace />} />
        <Route
          path="/roles/south-africa"
          element={<Navigate to="/recruitment/paralegal" replace />}
        />
        <Route path="/recruitment" element={<Navigate to="/" replace />} />

        {/* Reachable again. While role pages sat at "/:roleKey" this route was
            shadowed, so every unknown URL rendered the home page — which is
            also why the privacy link silently showed a job advert. */}
        <Route path="*" element={split(NotFoundPage)} />
      </Routes>
    </>
  );
}
