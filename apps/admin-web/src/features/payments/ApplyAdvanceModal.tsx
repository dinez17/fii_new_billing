import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { EntitySelect } from "../../components/EntitySelect";
import { api, errMessage } from "../../lib/api";
import { formatDate } from "../../lib/date";

interface AdvanceOptions {
  advances: { id: string; receiptNumber: string; paymentDate: string; available: string }[];
  invoices: { id: string; invoiceNumber: string; invoiceDate: string; balance: string }[];
}

const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const cents = (value: string) => Math.round(Number(value) * 100);

export function ApplyAdvanceModal({ close }: { close: () => void }) {
  const qc = useQueryClient();
  const [customerId, setCustomerId] = useState("");
  const [paymentId, setPaymentId] = useState("");
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const options = useQuery({
    queryKey: ["advance-options", customerId],
    enabled: !!customerId,
    queryFn: async ({ signal }) => (await api.get<AdvanceOptions>(`/payments/advances/${customerId}`, { signal })).data,
  });
  const receipt = options.data?.advances.find(row => row.id === paymentId);
  const remaining = cents(receipt?.available ?? "0");
  const allocation = (options.data?.invoices ?? []).flatMap(invoice => {
    const amount = amounts[invoice.id];
    return amount && Number(amount) > 0 ? [{ invoiceId: invoice.id, amount }] : [];
  });
  const total = allocation.reduce((sum, row) => sum + cents(row.amount), 0);
  const valid = Object.entries(amounts).every(([id, value]) => !value ||
    (/^\d{1,12}(\.\d{1,2})?$/.test(value) && cents(value) <= cents(options.data?.invoices.find(row => row.id === id)?.balance ?? "0")));
  const apply = useMutation({
    mutationFn: async () => (await api.post<{ receiptNumber: string; applied: string; remaining: string }>(
      `/payments/${paymentId}/apply-advance`, { requestId, allocations: allocation })).data,
    onSuccess: () => { void qc.invalidateQueries(); },
  });
  const reset = () => { setAmounts({}); setRequestId(crypto.randomUUID()); apply.reset(); };

  return <div className="modal-overlay"><div className="modal" role="dialog" aria-modal="true" aria-labelledby="apply-advance-title">
    <h3 id="apply-advance-title">Apply advance</h3>
    {apply.data ? <>
      <p>Applied {money.format(Number(apply.data.applied))} from receipt {apply.data.receiptNumber}.</p>
      <p>Remaining advance {money.format(Number(apply.data.remaining))}.</p>
      <div className="actions"><button onClick={close}>Done</button></div>
    </> : <>
      <fieldset disabled={apply.isPending}>
        <label>Customer</label>
        <EntitySelect kind="customers" value={customerId} onChange={id => { setCustomerId(id); setPaymentId(""); reset(); }}/>
        {options.isFetching && <p role="status">Loading advances and outstanding invoices…</p>}
        {options.isError && <p className="error">{errMessage(options.error)}</p>}
        {options.data && <>
          {options.data.advances.length ? <label>Advance receipt
            <select value={paymentId} onChange={e => { setPaymentId(e.target.value); reset(); }}>
              <option value="">Select receipt</option>
              {options.data.advances.map(row => <option key={row.id} value={row.id}>
                {row.receiptNumber} · {formatDate(row.paymentDate)} · {money.format(Number(row.available))} available
              </option>)}
            </select>
          </label> : <p>No unapplied advance receipts for this customer.</p>}
          {receipt && (options.data.invoices.length ? <>
            <table><thead><tr><th>Invoice</th><th>Outstanding</th><th>Apply ₹</th></tr></thead><tbody>
              {options.data.invoices.map(invoice => <tr key={invoice.id}>
                <td>{invoice.invoiceNumber}<br/><small>{formatDate(invoice.invoiceDate)}</small></td>
                <td>{money.format(Number(invoice.balance))}</td>
                <td><input type="number" min="0" step="0.01" max={invoice.balance}
                  aria-label={`Amount to apply to ${invoice.invoiceNumber}`} value={amounts[invoice.id] ?? ""}
                  onChange={e => { setAmounts({ ...amounts, [invoice.id]: e.target.value }); setRequestId(crypto.randomUUID()); apply.reset(); }}/></td>
              </tr>)}
            </tbody></table>
            <p>Applying {money.format(total / 100)} of {money.format(remaining / 100)} available.</p>
            {total > remaining && <p className="error">The total exceeds the available advance.</p>}
          </> : <p>This customer has no outstanding invoices.</p>)}
        </>}
      </fieldset>
      {apply.isError && <p className="error">{errMessage(apply.error)}</p>}
      <div className="actions">
        <button onClick={close} disabled={apply.isPending}>Cancel</button>
        <button className="primary" disabled={!receipt || !valid || total <= 0 || total > remaining || allocation.length > 100 || apply.isPending || options.isFetching}
          onClick={() => apply.mutate()}>{apply.isPending ? "Applying…" : "Apply advance"}</button>
      </div>
    </>}
  </div></div>;
}
