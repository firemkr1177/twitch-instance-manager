import { currentReviewer } from "@/lib/auth";
import Login from "./login";
import Review from "./review";

export const dynamic = "force-dynamic";

export default async function Page() {
  const name = await currentReviewer();
  return name ? <Review name={name} /> : <Login />;
}
