import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReplyNotifications from "./reply-notifications";
import { ReviewResults } from "./reviews-content";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  unstable_rethrow: vi.fn(),
  useRouter: () => ({ refresh }),
}));

const feedbackId = "review-1";
const reviewVersion = "a".repeat(64);
const draftText = "Thank you for your feedback.";
const editedText = "Thank you for sharing your feedback about the coffee.";
const manualText = "Thank you for leaving us a review.";
const fetchMock = vi.fn<typeof fetch>();
const feedback = {
  id: feedbackId,
  text: "Great coffee.",
  productValuation: 5,
  createdDate: "2026-11-18T00:00:00Z",
  productDetails: { nmId: 123456, productName: "Coffee" },
};

const storedReview = {
  ...feedback,
  reviewVersion,
  replyStatus: "open",
  draft: { status: "pending" },
};
const storedPage = {
  feedbacks: [storedReview],
  hasNext: false,
  lastSuccessAt: "2026-11-25T00:00:00.000Z",
};

async function renderInbox(page = 1) {
  // Resolve the async Server Component before rendering its interactive children.
  const results = await ReviewResults({ page });
  return render(<ReplyNotifications>{results}</ReplyNotifications>);
}

function enterManualReply() {
  const reply = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Reply",
  });
  fireEvent.change(reply, { target: { value: manualText } });
  return reply;
}

describe("Review inbox", () => {
  beforeEach(() => {
    refresh.mockReset();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("API_URL", "http://api.test");
    fetchMock.mockResolvedValueOnce(Response.json(storedPage));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("uses the live page during setup and displays its review metadata", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      Response.json({ code: "REVIEW_INBOX_NOT_CONFIGURED" }, { status: 503 }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({
        countUnanswered: 3,
        countArchive: 0,
        feedbacks: [
          {
            ...feedback,
            productDetails: { ...feedback.productDetails, size: " M " },
            userName: " Anna ",
            orderStatus: "returned",
          },
          { ...feedback, id: "review-2", orderStatus: "futureStatus" },
          { ...feedback, id: "review-3" },
        ],
      }),
    );
    await renderInbox();

    const count = screen.getByText("unanswered reviews in the last 3 days");
    expect(count.textContent).toBe("3 unanswered reviews in the last 3 days");
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL("http://api.test/feedbacks?take=51&skip=0"),
      expect.objectContaining({ cache: "no-store" }),
    );

    const cards = screen.getAllByRole("article");
    expect(cards).toHaveLength(3);
    const complete = cards[0]!;
    const unfamiliar = cards[1]!;
    const missing = cards[2]!;
    expect(within(complete).getByText("WB 123456 · Size M")).toBeTruthy();
    expect(within(complete).getByText("Returned")).toBeTruthy();
    expect(complete.querySelector("footer")?.textContent).toBe(
      "Anna · 18 Nov 2026",
    );
    expect(within(unfamiliar).getByText("Unknown order status")).toBeTruthy();
    expect(within(missing).getByText("WB 123456")).toBeTruthy();
    expect(within(missing).queryByText(/order status/i)).toBeNull();
    expect(missing.querySelector("footer")?.textContent).toBe("18 Nov 2026");
  });

  it("shows recovered reviews on stored inbox pages with the saved draft", async () => {
    fetchMock.mockReset();
    const recoveredReview = {
      ...storedReview,
      id: "recovered-review",
      text: "The older review showed up late.",
      draft: { status: "ready", text: draftText },
    };
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...storedPage, hasNext: true }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...storedPage, feedbacks: [recoveredReview] }),
    );

    const view = await renderInbox();
    expect(screen.getByRole("link", { name: "Next" }).getAttribute("href"))
      .toBe("/?page=2");
    view.rerender(
      <ReplyNotifications>{await ReviewResults({ page: 2 })}</ReplyNotifications>,
    );

    expect(screen.getByText(recoveredReview.text)).toBeTruthy();
    const preview = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Draft preview",
    });
    const reply = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Reply",
    });
    expect(preview.value).toBe(draftText);
    expect(reply.value).toBe("");
    expect(screen.queryByText(/last 3 days/i)).toBeNull();
    expect(screen.queryByRole("link", { name: "Next" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL("http://api.test/feedbacks/inbox?take=50&skip=50"),
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("uses live reviews before the first successful sync", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      Response.json({ feedbacks: [], hasNext: false, lastSuccessAt: null }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({ feedbacks: [feedback], countUnanswered: 1, countArchive: 0 }),
    );

    await renderInbox();
    expect(screen.getByText(feedback.text)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps an empty synced inbox on the stored source", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...storedPage, feedbacks: [] }),
    );

    await renderInbox();
    expect(screen.getByRole("heading", { name: "No unanswered reviews" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports an unavailable stored inbox without issuing a live request", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 503 }));

    await renderInbox();
    expect(screen.getByRole("alert").textContent).toMatch(/temporarily unavailable/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("generates and uses an edited draft before explicitly sending it", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ feedbackId, text: draftText }),
    );
    fetchMock.mockResolvedValueOnce(Response.json({ status: "submitted" }));
    await renderInbox();

    const generate = screen.getByRole<HTMLButtonElement>("button", {
      name: "Generate draft",
    });
    expect(generate.disabled).toBe(false);
    const reply = enterManualReply();
    fireEvent.click(generate);

    const preview = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Draft preview",
    });
    expect(preview.value).toBe(draftText);
    expect(reply.value).toBe(manualText);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL(`http://api.test/feedbacks/${feedbackId}/draft`),
      expect.objectContaining({ method: "POST" }),
    );

    fireEvent.change(preview, { target: { value: editedText } });
    fireEvent.click(screen.getByRole("button", { name: "Use draft" }));
    expect(reply.value).toBe(editedText);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
    await screen.findByText("Reply submitted.");
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      new URL(`http://api.test/feedbacks/${feedbackId}/answer`),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: editedText, reviewVersion }),
      }),
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps the reply after a version conflict and lets the seller approve the refreshed review", async () => {
    const oldVersion = "a".repeat(64);
    const newVersion = "b".repeat(64);
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(Response.json({
      ...storedPage,
      feedbacks: [{ ...storedReview, reviewVersion: oldVersion }],
    }));
    fetchMock.mockResolvedValueOnce(Response.json({ code: "WB_REVIEW_CHANGED" }, { status: 409 }));
    const view = await renderInbox();
    const reply = enterManualReply();
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send reply" });
    fireEvent.click(send);
    const conflict = await screen.findByRole("alert");
    expect(conflict.textContent).toMatch(/review changed/i);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(send.disabled).toBe(true);
    expect(reply.value).toBe(manualText);
    expect(fetchMock).toHaveBeenNthCalledWith(2, new URL(`http://api.test/feedbacks/${feedbackId}/answer`),
      expect.objectContaining({ body: JSON.stringify({ text: manualText, reviewVersion: oldVersion }) }));

    fetchMock.mockResolvedValueOnce(Response.json({
      ...storedPage,
      feedbacks: [{ ...storedReview, text: "The coffee arrived damaged.", reviewVersion: newVersion }],
    }));
    view.rerender(<ReplyNotifications>{await ReviewResults({ page: 1 })}</ReplyNotifications>);
    expect(screen.getByText("The coffee arrived damaged.")).toBeTruthy();
    expect(screen.getByText("Review updated. Read it before sending your reply.")).toBeTruthy();
    expect(reply.value).toBe(manualText);
    expect(send.disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockResolvedValueOnce(Response.json({ status: "submitted" }));
    fireEvent.click(send);
    await screen.findByText("Reply submitted.");
    expect(fetchMock).toHaveBeenNthCalledWith(4, new URL(`http://api.test/feedbacks/${feedbackId}/answer`),
      expect.objectContaining({ body: JSON.stringify({ text: manualText, reviewVersion: newVersion }) }));
  });

  it("loads saved drafts and refreshes the preview without overwriting edits", async () => {
    const queueReview = (savedDraft: string) => {
      fetchMock.mockResolvedValueOnce(
        Response.json({
          ...storedPage,
          feedbacks: [{ ...storedReview, draft: { status: "ready", text: savedDraft } }],
        }),
      );
    };
    fetchMock.mockReset();
    queueReview(draftText);
    const view = await renderInbox();
    const preview = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Draft preview",
    });
    expect(preview.value).toBe(draftText);
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeTruthy();
    const reply = enterManualReply();

    queueReview("A newer background draft.");
    view.rerender(
      <ReplyNotifications>{await ReviewResults({ page: 1 })}</ReplyNotifications>,
    );
    expect(preview.value).toBe("A newer background draft.");
    expect(reply.value).toBe(manualText);

    fireEvent.change(preview, { target: { value: editedText } });
    queueReview("Another background draft.");
    view.rerender(
      <ReplyNotifications>{await ReviewResults({ page: 1 })}</ReplyNotifications>,
    );
    expect(preview.value).toBe(editedText);
    expect(reply.value).toBe(manualText);
    fireEvent.click(screen.getByRole("button", { name: "Use draft" }));
    expect(reply.value).toBe(editedText);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    { replyStatus: "queued", message: "Reply queued for delivery." },
    { replyStatus: "sending", message: "Sending reply to Wildberries." },
    {
      replyStatus: "awaiting_confirmation",
      message: "Waiting for Wildberries to confirm the reply.",
    },
  ])(
    "shows $replyStatus without a second send action",
    async ({ replyStatus, message }) => {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(
        Response.json({
          ...storedPage,
          feedbacks: [{ ...storedReview, replyStatus }],
        }),
      );

      await renderInbox();
      expect(screen.getByText(message)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Send reply" })).toBeNull();
    },
  );

  it("requires a status check for an uncertain submission after reopening the inbox", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...storedPage,
        feedbacks: [
          { ...storedReview, replyStatus: "needs_check" },
          { ...storedReview, id: "submitted-review", replyStatus: "submitted" },
        ],
      }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({ id: feedbackId, answer: null, replyStatus: "needs_check" }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({ id: feedbackId, answer: null, replyStatus: "open" }),
    );

    await renderInbox();
    expect(screen.getAllByRole("article")).toHaveLength(1);
    enterManualReply();
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send reply" });
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Check reply status" }));
    await screen.findByText(/confirmed the reply yet/i);
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Check reply status" }));
    await screen.findByText(/wildberries currently shows no reply/i);
    expect(send.disabled).toBe(false);
  });

  it.each([
    {
      scenario: "a draft for another review",
      response: () => Response.json({ feedbackId: "review-2", text: draftText }),
      message: /valid draft/i,
      canSend: true,
    },
    {
      scenario: "a rate limit with a retry time",
      response: () =>
        new Response(null, {
          status: 429,
          headers: { "Retry-After": "12" },
        }),
      message: /wait 12 seconds/i,
      canSend: true,
    },
    {
      scenario: "a draft timeout",
      response: () => Response.json({ code: "DRAFT_TIMEOUT" }, { status: 504 }),
      message: /took too long/i,
      canSend: true,
    },
    {
      scenario: "a review that already has an answer",
      response: () =>
        Response.json({ code: "FEEDBACK_ALREADY_ANSWERED" }, { status: 409 }),
      message: /a reply already exists/i,
      canSend: false,
    },
  ])(
    "handles $scenario and preserves the manual reply",
    async ({ response, message, canSend }) => {
      fetchMock.mockResolvedValueOnce(response());
      await renderInbox();

      const reply = enterManualReply();
      fireEvent.click(screen.getByRole("button", { name: "Generate draft" }));

      const error = await screen.findByRole("alert");
      expect(error.textContent).toMatch(message);
      expect(screen.queryByRole("textbox", { name: "Draft preview" })).toBeNull();
      expect(reply.value).toBe(manualText);
      const send = screen.getByRole<HTMLButtonElement>("button", {
        name: "Send reply",
      });
      expect(send.disabled).toBe(!canSend);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
});
