import { readSchedulingFromRequest } from '@/modules/scheduling/deadline-http';
import { getHomeOverview } from '@/modules/productivity/home-overview-service';
import { productivityError } from '@/modules/productivity/productivity-errors';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return readSchedulingFromRequest(request, (actor) => getHomeOverview(actor), productivityError);
}
