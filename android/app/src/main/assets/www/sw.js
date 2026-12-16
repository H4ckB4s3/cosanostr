/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// If the loader is already loaded, just stop.
if (!self.define) {
  let registry = {};

  // Used for `eval` and `importScripts` where we can't get script URL by other means.
  // In both cases, it's safe to use a global var because those functions are synchronous.
  let nextDefineUri;

  const singleRequire = (uri, parentUri) => {
    uri = new URL(uri + ".js", parentUri).href;
    return registry[uri] || (
      
        new Promise(resolve => {
          if ("document" in self) {
            const script = document.createElement("script");
            script.src = uri;
            script.onload = resolve;
            document.head.appendChild(script);
          } else {
            nextDefineUri = uri;
            importScripts(uri);
            resolve();
          }
        })
      
      .then(() => {
        let promise = registry[uri];
        if (!promise) {
          throw new Error(`Module ${uri} didn’t register its module`);
        }
        return promise;
      })
    );
  };

  self.define = (depsNames, factory) => {
    const uri = nextDefineUri || ("document" in self ? document.currentScript.src : "") || location.href;
    if (registry[uri]) {
      // Module is already loading or loaded.
      return;
    }
    let exports = {};
    const require = depUri => singleRequire(depUri, uri);
    const specialDeps = {
      module: { uri },
      exports,
      require
    };
    registry[uri] = Promise.all(depsNames.map(
      depName => specialDeps[depName] || require(depName)
    )).then(deps => {
      factory(...deps);
      return exports;
    });
  };
}
define(['./workbox-aeb6ecaf'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "index.html",
    "revision": "fc01116d98582d7cfd9ecc17d1ab59f4"
  }, {
    "url": "img/yt.png",
    "revision": "4f7da83b4dedcfd7e93ea2ba57efacdf"
  }, {
    "url": "img/xrp.png",
    "revision": "bc4da45a542f48ea5ec464d38f3cab0f"
  }, {
    "url": "img/xlm.png",
    "revision": "fc5b738bcd635c935bad9b684c39f900"
  }, {
    "url": "img/x.png",
    "revision": "735d31353e35341db59a8e8e721bd536"
  }, {
    "url": "img/wa.png",
    "revision": "3b4305ccc383a613385c1b11064a1b1e"
  }, {
    "url": "img/vet.png",
    "revision": "b721da0e0841875283cd33f520f85a50"
  }, {
    "url": "img/usdt.png",
    "revision": "9f2d757e331893a5e8d61c6f82ef0e03"
  }, {
    "url": "img/usde.png",
    "revision": "dafbfdee11c3325e759559a4c42c400e"
  }, {
    "url": "img/usdc.png",
    "revision": "a28dcd68eead25413596caefd8a6787d"
  }, {
    "url": "img/uni.png",
    "revision": "10fa81ea26200ccb5d5fd8ed79ad492b"
  }, {
    "url": "img/trx.png",
    "revision": "0feef3375f68c2085cdae1bd280837d1"
  }, {
    "url": "img/ton.png",
    "revision": "4defeddcf4bf8487cb3b0e9ad6557c41"
  }, {
    "url": "img/tia.png",
    "revision": "63010f69cea1110979c12b543d824ad5"
  }, {
    "url": "img/tg.png",
    "revision": "61288cf4c988a0b69d32244d2114e278"
  }, {
    "url": "img/tempo.png",
    "revision": "69f6779f150cec93ed5dffa50649586a"
  }, {
    "url": "img/tel.png",
    "revision": "0c71827014a11ed2d0995c7747bbf00b"
  }, {
    "url": "img/tb.png",
    "revision": "aae25e138f8671fba4cbc1eb34f19295"
  }, {
    "url": "img/tao.png",
    "revision": "f2c54c711b975157c74d3871528901b3"
  }, {
    "url": "img/sui.png",
    "revision": "fb412cac1f26e7d5a901d7f550ebe895"
  }, {
    "url": "img/sol.png",
    "revision": "14dab85650833cc3cf52fa1336ed65b2"
  }, {
    "url": "img/sn.png",
    "revision": "02aebde8e662a3864bf3ef2fade6f4db"
  }, {
    "url": "img/skill.png",
    "revision": "27feb8907c300dd1f7b75ba14eb1e2c6"
  }, {
    "url": "img/simplex.png",
    "revision": "b2c68e1ef299c74cc10c116ec1ec5c2a"
  }, {
    "url": "img/signal.png",
    "revision": "ff017abd5c4bf7fa9afd357f7a06b26d"
  }, {
    "url": "img/shib.png",
    "revision": "351b493e9bbcf1215a5fe836f568fd0e"
  }, {
    "url": "img/shakestation.png",
    "revision": "323f79719e54451c42872addc97eb35f"
  }, {
    "url": "img/rumble.png",
    "revision": "b48b4797c293df85fd82400ce2e816cf"
  }, {
    "url": "img/render.png",
    "revision": "d3d8eba6725923def8365122187fddc8"
  }, {
    "url": "img/qr.png",
    "revision": "04038f2824d1e7e4a1a86662d15836c2"
  }, {
    "url": "img/pol.png",
    "revision": "e5f659530deefbf2849490c78b42e021"
  }, {
    "url": "img/pi.png",
    "revision": "9455b85f5eae1fcf48a234816906e1f3"
  }, {
    "url": "img/pepe.png",
    "revision": "62ce387a987786713f97a636704005f7"
  }, {
    "url": "img/op.png",
    "revision": "3440f2d855c8606a646d0fe60ec1b227"
  }, {
    "url": "img/onion.png",
    "revision": "d61ebb18bae977185edaf974c079fa42"
  }, {
    "url": "img/ondo.png",
    "revision": "d1094159bed20c56f4b3cbb120718ff0"
  }, {
    "url": "img/om.png",
    "revision": "a0de7bbf0fce0e19decd9b7940360e3d"
  }, {
    "url": "img/okb.png",
    "revision": "e3b6132f57296c567d2f594f6cd3651d"
  }, {
    "url": "img/nostr.png",
    "revision": "c9e248a0ac8942747e62a67a6808a39d"
  }, {
    "url": "img/nostr-logo.svg",
    "revision": "0a64c888e40e19ae72554a6567b08f64"
  }, {
    "url": "img/near.png",
    "revision": "c69e9ae40a9f8afe5790d0b2da7e167a"
  }, {
    "url": "img/namebase.png",
    "revision": "3c32b3d8f43b2410a1e9879357387ba9"
  }, {
    "url": "img/mnt.png",
    "revision": "574cd05a2b8ac14bb119315575d1c2e0"
  }, {
    "url": "img/matrix.png",
    "revision": "53221a9839d4d21d355c8825db1be50c"
  }, {
    "url": "img/mail.png",
    "revision": "e31d4860d100d1e84c0bf5d6a289ae04"
  }, {
    "url": "img/ltc.png",
    "revision": "c14c99d9fdaee0489efaaea06aa18b9d"
  }, {
    "url": "img/location.png",
    "revision": "fc882a97e5859182dec386236bfa0669"
  }, {
    "url": "img/ln.png",
    "revision": "908192bd1f40d6f765052d841b7f455c"
  }, {
    "url": "img/link.png",
    "revision": "566c175dbf2b7ead2c23e953c6415e56"
  }, {
    "url": "img/leo.png",
    "revision": "0440c7dd4eecec7ef7551a0f26064af7"
  }, {
    "url": "img/kas.png",
    "revision": "b86e19c5ab8e1d69945253493b5c073a"
  }, {
    "url": "img/jup.png",
    "revision": "bcfd14032927371031977366229090a4"
  }, {
    "url": "img/ig.png",
    "revision": "a2d35b502baa2247c7b6d61738ea118f"
  }, {
    "url": "img/icp.png",
    "revision": "4bcaa099231f88303b5b339058d6985f"
  }, {
    "url": "img/icon-maskable.png",
    "revision": "3e03559eac7db87648c0eee2dd14e213"
  }, {
    "url": "img/icon-512.png",
    "revision": "3e03559eac7db87648c0eee2dd14e213"
  }, {
    "url": "img/icon-192.png",
    "revision": "ad87a6278a81b1d9ba2e8de0267e0d32"
  }, {
    "url": "img/hype.png",
    "revision": "38ef550e3e8f8dfc54c44aee708d195d"
  }, {
    "url": "img/hns.png",
    "revision": "f337a4a67de2af90e4e4c7e8e5ad1aa3"
  }, {
    "url": "img/hbar.png",
    "revision": "f83edd19f63c3a0d95aa06d485b0b60e"
  }, {
    "url": "img/gh.png",
    "revision": "2ce8f9d3c04bdd135c8a902affd8b8ab"
  }, {
    "url": "img/fil.png",
    "revision": "cb58938a9a07de4737855e4f57c575d6"
  }, {
    "url": "img/fb.png",
    "revision": "8b3f5776c5be4a77c086d24b3cf9f00b"
  }, {
    "url": "img/fav.png",
    "revision": "dddc8981327c5a2d4f60df6a7b240045"
  }, {
    "url": "img/eth.png",
    "revision": "940256f36b96781e432a6663b62c753a"
  }, {
    "url": "img/etc.png",
    "revision": "8d53eceedc01069aaec8b6caf5712995"
  }, {
    "url": "img/ena.png",
    "revision": "7ff652edda5c7b7ef84cf5783b99c790"
  }, {
    "url": "img/dot.png",
    "revision": "30793b79f47068d48133760c9409e852"
  }, {
    "url": "img/doge.png",
    "revision": "03acdf7e09cd31b862cde5ff1a140c9c"
  }, {
    "url": "img/dcall.png",
    "revision": "67e5d8ea70d33609636bd9a295986ec7"
  }, {
    "url": "img/dai.png",
    "revision": "57d4b6efef7c9ed2efb7927e43c7029c"
  }, {
    "url": "img/cro.png",
    "revision": "5a225b9809c5d5c0357306da86ebcbce"
  }, {
    "url": "img/chainlink.png",
    "revision": "6b635b1ff28ded5793cd92edf0778023"
  }, {
    "url": "img/btc.png",
    "revision": "6b74c337a1baec8110778284023af1a3"
  }, {
    "url": "img/bsky.png",
    "revision": "3cc2ca353570c21f06da3cbb4efa0325"
  }, {
    "url": "img/bnb.png",
    "revision": "345d2e271ddebd675af66fddd32143c7"
  }, {
    "url": "img/bmos.png",
    "revision": "6309d78365d1eaceff70be337a31eec4"
  }, {
    "url": "img/bgb.png",
    "revision": "0ccdf7ab9d0ac68c5b5fa874c961eb0a"
  }, {
    "url": "img/bch.png",
    "revision": "e57f7ad7977581430cd120f36af296f6"
  }, {
    "url": "img/bat.png",
    "revision": "fdfd1da0dc1d79476c86288ccb70c637"
  }, {
    "url": "img/avax.png",
    "revision": "1f6880cb0c08cb86482b085624c1cff2"
  }, {
    "url": "img/atom.png",
    "revision": "047fc9ae0b8adee6d78435f4cda7defb"
  }, {
    "url": "img/ada.png",
    "revision": "0ee6805b870f64ec5ef39856df7804e7"
  }, {
    "url": "img/aave.png",
    "revision": "7a5efbdb4596c963c4343c0385c9d9cb"
  }, {
    "url": "assets/qr-scanner-worker.min-CJaXo3yu.js",
    "revision": null
  }, {
    "url": "assets/index-OwI0E5Zv.css",
    "revision": null
  }, {
    "url": "assets/index-Bv7jS8T1.js",
    "revision": null
  }, {
    "url": "img/fav.png",
    "revision": "dddc8981327c5a2d4f60df6a7b240045"
  }, {
    "url": "img/icon-192.png",
    "revision": "ad87a6278a81b1d9ba2e8de0267e0d32"
  }, {
    "url": "img/icon-512.png",
    "revision": "3e03559eac7db87648c0eee2dd14e213"
  }, {
    "url": "img/icon-maskable.png",
    "revision": "3e03559eac7db87648c0eee2dd14e213"
  }, {
    "url": "manifest.webmanifest",
    "revision": "598cf19106d8b884214e491b2a596f75"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(new workbox.NavigationRoute(workbox.createHandlerBoundToURL("/index.html"), {
    denylist: [/^\/api\//]
  }));
  workbox.registerRoute(({
    url
  }) => url.pathname.startsWith("/api/"), new workbox.NetworkOnly(), 'GET');

}));
