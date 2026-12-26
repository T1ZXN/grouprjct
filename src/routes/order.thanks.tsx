import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { verifyCheckoutSessionApi } from "~/lib/checkout-api";
import type { OrderSummary } from "~/lib/checkout-service";
import { CHECKOUT_EMAIL } from "~/lib/checkout";
import { formatGBP } from "~/lib/pricing";

/**
 * /order/thanks — the return page from Stripe Checkout.
 *
 * Stripe redirects here with `?session_id=cs_…`. This page asks OUR OWN server
 * (GET /api/checkout?session_id=…) to retrieve the session with the secret key
 * and show the REAL order summary: the line items Stripe recorded, the total
 * actually charged and the payment status.
 *
 * HONESTY: the page only says the payment is received when Stripe reports the
 * session's payment_status as "paid". Any other state (or a failed / impossible
 * verification) says plainly that no payment has been confirmed — it never
 * invents an order, a receipt or a payment confirmation. The catalogue is
 * sample data and we still verify fitment before confirming an order.
 */
export const Route = createFileRoute("/order/thanks")({
  validateSearch: (search: Record<string, unknown>): { session_id?: string } => ({
    session_id: typeof search.session_id === "string" ? search.session_id : undefined,
  }),
  head: () => ({
    meta: [
      { title: "Order confirmation | N2 Wheels" },
      {
        name: "description",
        content:
          "Your N2 Wheels payment result, verified with our payment provider. All catalogue data is sample data.",
      },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: OrderThanksPage,
});

type VerifyState =
  | { status: "missing" }
  | { status: "loading" }
  | { status: "verified"; order: OrderSummary }
  | { status: "unverified" };

function penceToGbp(pence: number): string {
  return formatGBP(pence / 100);
}

function OrderThanksPage() {
  const { session_id } = Route.useSearch();
  const [state, setState] = useState<VerifyState>(() =>
    session_id ? { status: "loading" } : { status: "missing" },
  );

  useEffect(() => {
    if (!session_id) {
      setState({ status: "missing" });
      return;
    }
    let alive = true;
    setState({ status: "loading" });
    verifyCheckoutSessionApi(session_id)
      .then((result) => {
        if (!alive) return;
        if (result && result.ok && result.order) {
          setState({ status: "verified", order: result.order });
        } else {
          setState({ status: "unverified" });
        }
      })
      .catch(() => {
        if (alive) setState({ status: "unverified" });
      });
    return () => {
      alive = false;
    };
  }, [session_id]);

  return (
    <section className="border-t border-line bg-night">
      <div className="container-x py-10 sm:py-14">
        <span className="sample-chip">Sample data</span>
        <h1 className="mt-5 text-3xl font-bold tracking-tight text-white sm:text-4xl">
          Your payment
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-steel">
          This page confirms your card payment directly with our payment provider.
          Every catalogue item is sample data — we verify fitment and availability
          for your exact vehicle before confirming your order.
        </p>

        {state.status === "loading" && (
          <div className="mt-8 rounded-xl border border-white/10 bg-carbon p-6 text-sm text-steel">
            Checking your payment with our payment provider…
          </div>
        )}

        {state.status === "missing" && (
          <div className="mt-8 rounded-xl border border-white/10 bg-carbon p-6 sm:p-8">
            <h2 className="text-xl font-bold text-white">No payment reference found</h2>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-steel">
              This page needs the payment reference our payment provider adds when
              you return from checkout. If you have just paid, check your email
              receipt from Stripe, or email us at{" "}
              <a
                className="font-semibold text-white underline underline-offset-2"
                href={`mailto:${CHECKOUT_EMAIL}`}
              >
                {CHECKOUT_EMAIL}
              </a>{" "}
              and we will look it up.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link to="/checkout" className="btn btn-outline">
                Back to checkout
              </Link>
              <Link to="/basket" className="btn btn-outline">
                View basket
              </Link>
            </div>
          </div>
        )}

        {state.status === "unverified" && (
          <div className="mt-8 rounded-xl border border-race/30 bg-race/5 p-6 sm:p-8">
            <h2 className="text-xl font-bold text-white">
              We could not confirm a payment
            </h2>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-steel">
              We could not verify this payment with our payment provider just now,
              so this page is not confirming that anything was paid. If your card
              was charged, you will have a receipt from Stripe by email — send it
              to{" "}
              <a
                className="font-semibold text-white underline underline-offset-2"
                href={`mailto:${CHECKOUT_EMAIL}`}
              >
                {CHECKOUT_EMAIL}
              </a>{" "}
              and our team will check it for you.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link to="/checkout" className="btn btn-outline">
                Back to checkout
              </Link>
              <Link to="/basket" className="btn btn-outline">
                View basket
              </Link>
            </div>
          </div>
        )}

        {state.status === "verified" && <OrderReceipt order={state.order} />}
      </div>
    </section>
  );
}

function OrderReceipt({ order }: { order: OrderSummary }) {
  const heading = order.paid ? "Payment received" : "Payment not completed";
  return (
    <div className="mt-8 grid items-start gap-8 lg:grid-cols-[1fr_360px]">
      <div className="overflow-hidden rounded-xl border border-white/10 bg-carbon">
        <div
          className={`border-b px-5 py-4 ${
            order.paid ? "border-line bg-coal/60" : "border-race/30 bg-race/5"
          }`}
        >
          <h2 className="text-lg font-bold text-white" data-payment-status={order.payment_status}>
            {heading}
          </h2>
          <p className="mt-1.5 text-sm leading-relaxed text-steel">
            {order.paid
              ? "Stripe confirmed your payment to N2 Wheels. A receipt is sent to the email address you entered at checkout."
              : "Stripe has not confirmed a completed payment for this checkout, so no order has been paid for. You can return to your basket and try again."}
          </p>
          {order.order_id && (
            <p className="mt-2 text-sm text-white">
              Order reference:{" "}
              <span className="font-semibold">{order.order_id}</span>
            </p>
          )}
          {order.email && (
            <p className="mt-1 text-sm text-steel">
              Receipt email: <span className="text-white">{order.email}</span>
            </p>
          )}
        </div>
        <div className="px-5 py-4">
          <h3 className="text-xs font-bold uppercase tracking-wider text-steel">
            What you paid for
          </h3>
          {order.lines.length === 0 ? (
            <p className="mt-3 text-sm text-steel">
              The payment provider did not return a line-item breakdown. Your
              receipt email from Stripe lists everything paid for.
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-line">
              {order.lines.map((line, i) => (
                <li
                  key={`${line.name}-${i}`}
                  className="flex items-start justify-between gap-4 py-2.5 text-sm"
                >
                  <span className="text-white">
                    {line.quantity} × {line.name}
                  </span>
                  <span className="whitespace-nowrap font-semibold text-white">
                    {penceToGbp(line.amountPence)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-4 border-t border-line pt-3 text-sm">
            <div className="flex items-center justify-between gap-4">
              <span className="text-steel">Total {order.paid ? "paid" : "on this checkout"}</span>
              <span className="text-base font-bold text-white">
                {penceToGbp(order.totalPence)}
              </span>
            </div>
          </div>
          <p className="mt-4 text-xs leading-relaxed text-steel-dim">
            All catalogue items are sample data. We verify compatibility and
            availability for your exact vehicle before confirming your order. Any
            question about this payment? Email{" "}
            <a
              className="font-semibold text-white underline underline-offset-2"
              href={`mailto:${CHECKOUT_EMAIL}`}
            >
              {CHECKOUT_EMAIL}
            </a>
            .
          </p>
        </div>
      </div>
      <div className="rounded-xl border border-white/10 bg-carbon p-5">
        <h2 className="text-sm font-bold uppercase tracking-wider text-white">
          What happens next
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-steel">
          {order.paid
            ? "Our team checks the exact fitment for your vehicle and confirms availability and delivery with you by email."
            : "Nothing has been paid. Return to your basket to try the payment again, or email our team and we will help."}
        </p>
        <div className="mt-5 flex flex-col gap-3">
          <Link to="/tyres" className="btn btn-red">
            Browse Tyres
          </Link>
          <Link to="/wheels" className="btn btn-outline">
            Browse Alloy Wheels
          </Link>
        </div>
      </div>
    </div>
  );
}
