import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

export async function proxy(request: NextRequest) {
  // Keeps already-printed passes working. Every QR issued before the gate was split out of the
  // admin area points at /admin/scanner, which sits under the admin-only layout — a volunteer
  // scanning one would be redirected to the home page before the page ever ran. This runs
  // before layouts do, so they land on /gate with their bid/tno/sig intact.
  if (request.nextUrl.pathname === '/admin/scanner' || request.nextUrl.pathname.startsWith('/admin/scanner/')) {
    const gate = request.nextUrl.clone()
    gate.pathname = '/gate'
    return NextResponse.redirect(gate)
  }

  // The selling desk, for the same reason and with the same trap. /admin/* is the admin-only
  // layout, which redirects anyone who is not a full admin straight to the home page — so a
  // volunteer told to open /admin/agent would simply bounce off the front page with nothing
  // explaining why. The desk really lives at /agent; this makes the obvious guess work too,
  // rather than making volunteers at a counter learn which of two URLs is the real one.
  if (request.nextUrl.pathname === '/admin/agent' || request.nextUrl.pathname.startsWith('/admin/agent/')) {
    const desk = request.nextUrl.clone()
    desk.pathname = '/agent'
    return NextResponse.redirect(desk)
  }

  let supabaseResponse = NextResponse.next({
    request,
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // This is the magic line that fixes the "Invalid Refresh Token" error.
  // It automatically refreshes the session if it's about to expire.
  // getClaims() verifies the login token locally when the project uses signing keys (no round trip to Supabase,
  // which is in Sydney) and otherwise asks Supabase Auth, exactly like getUser(). It refreshes an expiring session too.
  const { data: claimsData } = await supabase.auth.getClaims()
  const user = claimsData?.claims?.sub ? { id: claimsData.claims.sub } : null

  // --- THE GLOBAL API BOUNCER ---
  // Only intercept requests going to the /api/ folder
  if (request.nextUrl.pathname.startsWith('/api/')) {
    
    // Always allow CORS preflight requests to pass through
    if (request.method === 'OPTIONS') {
      return supabaseResponse;
    }

    // 🛡️ THE MASTER WHITELIST (Path + Method matching)
    const isPublicRoute = [
      // 🟢 Fully Public Interactions (Guests sending data to you)
      { path: '/api/contact', methods: ['POST'] },
      { path: '/api/auth/check-status', methods: ['POST'] },

      // 🟡 Public Read / Protected Write (Guests can view, but only logged-in users can modify)
      { path: '/api/community', methods: ['GET'] },
      { path: '/api/events', methods: ['GET'] },
      { path: '/api/mart', methods: ['GET'] },
      { path: '/api/partners', methods: ['GET'] },
      { path: '/api/team', methods: ['GET'] },
      { path: '/api/profile/check-email', methods: ['GET'] },
      { path: '/api/business/verify', methods: ['GET'] },

      // ⚙️ Site Configurations (Allows your homepage and UI to render for guests)
      { path: '/api/admin/popup', methods: ['GET'] },
      { path: '/api/admin/settings', methods: ['GET'] },
      { path: '/api/settings/slider', methods: ['GET'] },
      { path: '/api/settings/gallery', methods: ['GET'] },
      { path: '/api/settings/social', methods: ['GET'] },
      { path: '/api/settings/community-stats', methods: ['GET'] },
      
      // 💸 Razorpay server-to-server calls (no user session). Both routes verify their own
      // credentials: the webhook checks X-Razorpay-Signature, reconcile checks CRON_SECRET or admin.
      { path: '/api/razorpay/webhook', methods: ['POST'] },
      { path: '/api/razorpay/reconcile', methods: ['GET'] },

      // 🏷️ "Which shop referred me?" Answered only from the caller's OWN HttpOnly referral
      // cookie, so a guest who scanned a QR at a counter can be shown whose poster it was
      // before they have signed in. It takes no code and cannot be asked about anyone else,
      // which is what keeps our partner list off the public internet. POST (marking the
      // greeting as seen) is NOT public: it writes to a signed-in person's own claim row.
      { path: '/api/referrals/attribution', methods: ['GET'] },

      // 📧 Unsubscribe links in bulk emails. Recipients are not logged in; the link carries a signed token.
      { path: '/api/email/unsubscribe', methods: ['GET', 'POST'] },
    ].some(rule => 
      // Allow exact matches OR sub-paths (like /api/events/123), as long as the method matches!
      (request.nextUrl.pathname === rule.path || request.nextUrl.pathname.startsWith(`${rule.path}/`)) 
      && rule.methods.includes(request.method)
    );

    // IF THEY ARE NOT LOGGED IN AND TRIED TO HIT A SECURE ROUTE: KICK THEM OUT.
    if (!user && !isPublicRoute) {
      console.warn(`🔒 Bouncer blocked unauthorized ${request.method} request at: ${request.nextUrl.pathname}`);
      return NextResponse.json(
        { error: 'Unauthorized: Global Security Enforced.' }, 
        { status: 401 }
      );
    }
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * Feel free to add other uploads/public folders here.
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}