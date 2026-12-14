import type { Metadata } from 'next';
import { Inter } from "next/font/google";
import "./globals.css";
import Script from "next/script";
import Navbar from "@/components/Navbar";
import Preloader from "@/components/Preloader";
import { AlertProvider } from "@/context/AlertContext";
import { ConfirmProvider } from "@/context/ConfirmContext";
import Footer from "@/components/Footer";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { Analytics } from "@vercel/analytics/next";
import { WhatsAppTribe } from '@/components/ui/WhatsappTribe';
import ReferralClaim from '@/components/ReferralClaim';
import MetaPixelEvents from '@/components/MetaPixel';

// 🔥 Import the new client-side gatekeeper
import ConditionalGate from '@/components/ConditionalGate'; 

const inter = Inter({ subsets: ["latin"] });

/**
 * Meta (Facebook) Pixel, for the ads.
 *
 * Not a secret — it is read straight out of the page source by anyone who looks, and by Meta's
 * own Pixel Helper extension. It sits here as a named constant rather than buried in the
 * snippet so there is one place to change it, and so it is obvious which account the site is
 * reporting to.
 */
const META_PIXEL_ID = '1603760395101468';

// 🔥 FULL METADATA SETUP (Works perfectly because this is now a Server Component)
export const metadata: Metadata = {
  metadataBase: new URL('https://www.punerimallus.com'), 
  title: 'Puneri Mallus | The Hub for Malayalees in Pune',
  description: 'Join the ultimate community for Malayalees in Pune and PCMC. Connect with verified businesses, professionals, and fellow Mallus.',
  openGraph: {
    title: 'Puneri Mallus | The Hub for Malayalees in Pune',
    description: 'Join the ultimate community for Malayalees in Pune and PCMC. Connect with verified businesses, professionals, and fellow Mallus.',
    url: '/', 
    siteName: 'Puneri Mallus',
    // og-image.png, not logo_main.png: the logo has a transparent background and a WHITE
    // "puneri" wordmark, so WhatsApp and the rest composited it onto their own white card and
    // half the name vanished. og-image.png is the same mark on black at the 1200x630 every
    // platform wants. Rebuild it with scripts/make-og-image.mjs if the logo changes.
    images: [
      {
        url: '/og-image.png',
        width: 1200,
        height: 630,
        alt: 'Puneri Mallus — The Hub for Malayalees in Pune',
      },
    ],
    locale: 'en_IN',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Puneri Mallus',
    description: 'The professional hub for Malayalees in Pune and PCMC.',
    images: ['/og-image.png'],
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark scroll-smooth overflow-x-hidden" suppressHydrationWarning>
      <head>
        {/* Returning within the same session: hide the intro before first paint so it never flashes. */}
        <script dangerouslySetInnerHTML={{ __html: "try{if(sessionStorage.getItem('pm_intro_seen')==='1')document.documentElement.setAttribute('data-intro','seen')}catch(e){}" }} />
      </head>
      <body className={`${inter.className} antialiased bg-black text-white selection:bg-brandRed/30 overflow-x-hidden w-full`}>
        {/*
          Meta Pixel. `afterInteractive` is what Meta's own Next.js guidance asks for: the page
          paints first, then the pixel loads and fires its PageView. Loading it any earlier
          would put a third-party request in front of the first paint for no gain, since the
          event is reported asynchronously either way.

          The snippet is Meta's, pasted as issued apart from two changes: the id is
          interpolated, and the PageView is skipped on /admin, /gate and /agent. Our own staff
          clicking round the box office all day would otherwise teach Meta's optimiser that our
          best audience is us, and those URLs carry booking and event ids no ad network needs.

          The first PageView is fired HERE rather than from the React component that handles
          route changes, because this runs in the page and can read location.pathname
          synchronously — no window in which fbq exists but has not been told what page it is
          on. MetaPixelEvents below picks it up from the first client-side navigation onward,
          which the snippet cannot see at all.

          It guards on `f.fbq` itself, so it is safe if React ever mounts it twice.
        */}
        <Script
          id="meta-pixel"
          strategy="afterInteractive"
          dangerouslySetInnerHTML={{
            __html: `
!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
fbq('init', '${META_PIXEL_ID}');
if (!new RegExp('^/(admin|gate|agent)(/|$)').test(location.pathname)) fbq('track', 'PageView');
            `.trim(),
          }}
        />
        {/* The scriptless fallback, exactly as Meta issues it. Has to be a bare <img>: there is
            no JavaScript in a <noscript>, so next/image cannot run here — and for the same
            reason it cannot check the path, so this one does fire on /admin. Left as issued: it
            only reaches people browsing with JavaScript switched off, which the box office and
            the door scanner do not work without anyway. */}
        <noscript>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            height="1"
            width="1"
            style={{ display: 'none' }}
            alt=""
            src={`https://www.facebook.com/tr?id=${META_PIXEL_ID}&ev=PageView&noscript=1`}
          />
        </noscript>

        {/* No UI. Binds a business's QR scan to whoever signs in on this device, wherever on
            the site they do it — which is what lets somebody scan at a shop on their phone and
            pay from a laptop later with the business still credited. */}
        <ReferralClaim />

        {/* No UI. Reports a PageView on every client-side route change, which the inline snippet
            above cannot see — without it Meta would record one page view per visit. */}
        <MetaPixelEvents />

        <AlertProvider>
          <ConfirmProvider>
            <Preloader />
            <Navbar />
            <main className="min-h-screen w-full overflow-x-hidden">
              {children}
            
              {/* 🔥 Client-side path checking happens safely inside this component */}
              <ConditionalGate />
            
              <Script
                id="razorpay-checkout-js"
                src="https://checkout.razorpay.com/v1/checkout.js"
                strategy="lazyOnload"
              />
              <SpeedInsights />
              <Analytics/>
            </main>
            <Footer />
          </ConfirmProvider>
        </AlertProvider>
        <WhatsAppTribe 
          label="JOIN OUR COMMUNITY " 
        />
      </body>
    </html>
  );
}