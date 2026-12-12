// The screen for open_order_form: the library's order form.
import { createRoot } from "react-dom/client";
import { OrderForm, type FormOptions, type Prefill } from "./components/order-form";
import { Status, useWidget } from "./widget";

function OrderFormPage() {
  const state = useWidget<FormOptions & { prefill: Prefill }>("Stockroom order form");
  if (!state.data) return <Status state={state} />;
  return (
    <main>
      <OrderForm title="New order" options={state.data} prefill={state.data.prefill} app={state.app} />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrderFormPage />);
