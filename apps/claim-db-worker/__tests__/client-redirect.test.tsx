import React from "react";
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientRedirect } from "../components/ClientRedirect";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

describe("ClientRedirect", () => {
  beforeEach(() => {
    push.mockClear();
  });

  it("preserves the claim URL for ordinary values", () => {
    render(
      <ClientRedirect
        searchParams={{
          projectID: "proj_abc",
          utm_source: "create-db",
          utm_medium: "cli",
        }}
      />
    );
    expect(push).toHaveBeenCalledWith(
      "/api/claim?projectID=proj_abc&utm_source=create-db&utm_medium=cli"
    );
  });

  it("round-trips special characters without adding parameters", () => {
    const params = {
      projectID: "a b&c#d",
      utm_source: '100%+1/ä"$',
      utm_medium: "x=y",
    };
    render(<ClientRedirect searchParams={params} />);

    const url = new URL(push.mock.calls[0][0], "http://x");
    expect([...url.searchParams]).toEqual(Object.entries(params));
  });

  it("uses the first value of each repeated parameter", () => {
    render(
      <ClientRedirect
        searchParams={{
          projectID: ["first", "second"],
          utm_source: ["create-db", "other"],
          utm_medium: ["cli", "web"],
        }}
      />
    );
    expect(push).toHaveBeenCalledWith(
      "/api/claim?projectID=first&utm_source=create-db&utm_medium=cli"
    );
  });

  it("defaults missing attribution to unknown", () => {
    render(<ClientRedirect searchParams={{ projectID: "proj_abc" }} />);
    expect(push).toHaveBeenCalledWith(
      "/api/claim?projectID=proj_abc&utm_source=unknown&utm_medium=unknown"
    );
  });

  it.each([undefined, "undefined"])(
    "skips the redirect for projectID %j",
    (projectID) => {
      render(<ClientRedirect searchParams={{ projectID }} />);
      expect(push).not.toHaveBeenCalled();
    }
  );
});
