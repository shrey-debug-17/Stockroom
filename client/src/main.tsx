import "@fontsource-variable/atkinson-hyperlegible-next";
import "@fontsource-variable/archivo/wdth.css";
import "./styles.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { Boxes, ChartNoAxesColumn, ClipboardList, PackageOpen, UsersRound, Truck } from "lucide-react";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Link, Redirect, Route, Switch, useLocation } from "wouter";
import { queryClient, trpc, useWaiting } from "./api";
import { Guard, UpdateNotice } from "./components/Guard";
import { Toasts } from "./components/toast";
import { Waiting } from "./components/trials";
import { Loading, LoadError } from "./components/ui";
import { AccountPage } from "./pages/Account";
import { BatchPage } from "./pages/Batch";
import { InvoicePage } from "./pages/Invoice";
import { InvoicesPage } from "./pages/Invoices";
import { ReceivingPage } from "./pages/Receiving";
import { ReportsPage } from "./pages/Reports";
import { SignInPage } from "./pages/SignIn";
import { ProductStockPage, StockPage } from "./pages/Stock";
import { ChallanPage, ChallansPage } from "./pages/Challans";
import { DispatchListPage, DispatchPage } from "./pages/Dispatch";
import { TrialsPage } from "./pages/Trials";
import { ActivityPage } from "./pages/Activity";
import { BillPage, BillsPage } from "./pages/Bills";
import { SupplierPage } from "./pages/Supplier";
import { productKeyOf } from "./links";

function App() {
  const me = trpc.auth.me.useQuery();
  const [place] = useLocation();
  if (me.isPending) return <main className="page"><Loading what="Stockroom" /></main>;

  if (me.isError) return <main className="page"><LoadError error={me.error} retry={() => void me.refetch()} /></main>;
  if (!me.data) return <SignInPage />;
  return (
    <>
      <header className="top">
        <Link href="/invoices" className="brand">
          <span className="brand-mark" aria-hidden="true" />
          Stockroom
        </Link>
        <MainMenu />
      </header>
      <main className="page">
        <UpdateNotice />
        <Guard place={place}>
          <Switch>
            <Route path="/invoices" component={InvoicesPage} />
            <Route path="/invoices/:id">{({ id }) => <InvoicePage key={id} id={id} />}</Route>
            <Route path="/suppliers/:key">{({ key }) => <SupplierPage key={key} supplierKey={key} />}</Route>
            <Route path="/receiving" component={ReceivingPage} />
            <Route path="/receiving/:id">{({ id }) => <BatchPage key={id} id={id} />}</Route>
            <Route path="/stock" component={StockPage} />
            <Route path="/dispatch" component={DispatchListPage} />
            <Route path="/dispatch/trials" component={TrialsPage} />
            <Route path="/dispatch/bills" component={BillsPage} />
            <Route path="/dispatch/bills/:id">{({ id }) => <BillPage key={id} id={id} />}</Route>
            <Route path="/dispatch/:id">{({ id }) => <DispatchPage key={id} id={id} />}</Route>
            <Route path="/stock/trials">
              <Redirect to="/dispatch/trials" replace />
            </Route>
            <Route path="/stock/challans" component={ChallansPage} />
            <Route path="/stock/challans/:id">{({ id }) => <ChallanPage key={id} id={id} />}</Route>
            <Route path="/stock/:key">{({ key }) => <ProductStockPage key={key} productKey={productKeyOf(key)} />}</Route>
            <Route path="/reports" component={ReportsPage} />
            <Route path="/team" component={AccountPage} />
            <Route path="/team/activity" component={ActivityPage} />
            <Route path="/">
              <Redirect to="/invoices" replace />
            </Route>
            <Route>
              <h1>Page not found</h1>
              <p>
                <Link href="/invoices">Go to invoices</Link>
              </p>
            </Route>
          </Switch>
        </Guard>
      </main>
    </>
  );
}

function MainMenu() {
  const [place] = useLocation();
  const waiting = useWaiting();
  // Somebody else may have uploaded a register since: looked up again on the way to another page, once a minute at most.
  useEffect(() => {
    if (waiting.dataUpdatedAt && Date.now() - waiting.dataUpdatedAt > 60_000) void waiting.refetch();
  }, [place]);
  return (
    <nav aria-label="Main">
      <NavLink to="/invoices" also="/suppliers" icon={<ClipboardList aria-hidden />} label="Invoices" />
      <NavLink to="/receiving" icon={<PackageOpen aria-hidden />} label="Receiving" />
      <NavLink to="/dispatch" icon={<Truck aria-hidden />} label="Dispatch" waiting={waiting.data && waiting.data.sort + waiting.data.bills} />
      <NavLink to="/stock" icon={<Boxes aria-hidden />} label="Stock" />
      <NavLink to="/reports" icon={<ChartNoAxesColumn aria-hidden />} label="Reports" />
      <NavLink to="/team" icon={<UsersRound aria-hidden />} label="Team" />
    </nav>
  );
}

function NavLink({ to, also, icon, label, waiting = 0 }: { to: string; also?: string; icon: React.ReactNode; label: string; waiting?: number }) {
  const [place] = useLocation();
  const inside = [to, also].some((at) => at && (place === at || place.startsWith(`${at}/`)));
  return (
    <Link href={to} aria-current={inside ? "page" : undefined}>
      {icon}
      <span>{label}</span>
      <Waiting count={waiting} />
    </Link>
  );
}

createRoot(document.getElementById("root")!).render(
  <trpc.Provider queryClient={queryClient}>
    <QueryClientProvider client={queryClient}>
      <Guard place="">
        <App />
      </Guard>
      <Toasts />
    </QueryClientProvider>
  </trpc.Provider>,
);
