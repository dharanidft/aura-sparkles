import { NextResponse } from "next/server";
import path from "path";
import { getAuthenticatedCustomerFromRequest } from "@/lib/session";
import { deleteCustomerAddress, getCustomerAddresses, getAddressById } from "@/lib/customer-store";
import { withFileMutex } from "@/lib/json-store";

export const runtime = "nodejs";
const ADDRESSES_FILE = path.join(process.cwd(), "data", "addresses.json");

export async function DELETE(
  request: Request,
  { params }: { params: { addressId: string } }
) {
  const session = getAuthenticatedCustomerFromRequest(request);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized. Please log in." }, { status: 401 });
  }

  const { addressId } = params;
  if (!addressId) {
    return NextResponse.json({ error: "Address ID is required." }, { status: 400 });
  }

  const result = await withFileMutex(ADDRESSES_FILE, () => {
    const existing = getAddressById(addressId, session.uid);
    if (!existing) return { notFound: true as const };

    const deleted = deleteCustomerAddress(addressId, session.uid);
    if (!deleted) return { failed: true as const };

    return { updatedAddresses: getCustomerAddresses(session.uid) };
  });

  if ("notFound" in result) {
    return NextResponse.json({ error: "Address not found or permission denied." }, { status: 404 });
  }
  if ("failed" in result) {
    return NextResponse.json({ error: "Failed to delete address." }, { status: 500 });
  }

  return NextResponse.json({
    success: true,
    message: "Address deleted successfully.",
    addresses: result.updatedAddresses,
  });
}
