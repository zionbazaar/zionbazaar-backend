const { getDefaultShippingEngineConfig, getEffectiveShippingConfig } = require('./shippingConfig');

function makeLink(key, label, href, order, options = {}) {
  return {
    key,
    label,
    href,
    order,
    isVisible: options.isVisible !== undefined ? options.isVisible : true,
    matchCategory: options.matchCategory || '',
    riskTag: options.riskTag || 'standard',
    isCustom: Boolean(options.isCustom)
  };
}

function makeSubGroup(key, label, icon, order, links, options = {}) {
  return {
    key,
    label,
    icon,
    order,
    isVisible: options.isVisible !== undefined ? options.isVisible : true,
    matchCategory: options.matchCategory || '',
    riskTag: options.riskTag || 'standard',
    isCustom: Boolean(options.isCustom),
    links
  };
}

function makeCategory(key, label, href, icon, order, subGroups, options = {}) {
  return {
    key,
    label,
    href,
    icon,
    order,
    isVisible: options.isVisible !== undefined ? options.isVisible : true,
    matchCategory: options.matchCategory !== undefined ? options.matchCategory : label,
    riskTag: options.riskTag || 'standard',
    isCustom: Boolean(options.isCustom),
    navType: options.navType || 'category',
    subGroups
  };
}

function getDefaultNavTree() {
  return [
    makeCategory(
      'electronics',
      'Electronics',
      'shop.html?category=Electronics',
      'fa-solid fa-mobile-screen',
      1,
      [
        makeSubGroup('mobiles', 'Mobiles', 'fa-solid fa-mobile-screen', 1, [
          makeLink('best-smartphones', 'Best Smartphones', 'shop.html?category=Electronics&search=Smartphones', 1),
          makeLink('power-banks', 'Power Banks', 'shop.html?category=Electronics&search=Power%20Banks', 2),
          makeLink('fast-chargers', 'Fast Chargers', 'shop.html?category=Electronics&search=Fast%20Chargers', 3),
          makeLink('cases-covers', 'Cases & Covers', 'shop.html?category=Electronics&search=Cases%20&%20Covers', 4)
        ]),
        makeSubGroup('computing', 'Computing', 'fa-solid fa-laptop', 2, [
          makeLink('laptops', 'Laptops', 'shop.html?category=Electronics&search=Laptops', 1),
          makeLink('gaming-monitors', 'Gaming Monitors', 'shop.html?category=Electronics&search=Gaming%20Monitors', 2),
          makeLink('keyboards-mouse', 'Keyboards & Mouse', 'shop.html?category=Electronics&search=Keyboards%20&%20Mouse', 3),
          makeLink('printers', 'Printers', 'shop.html?category=Electronics&search=Printers', 4)
        ]),
        makeSubGroup('audio', 'Audio', 'fa-solid fa-headphones', 3, [
          makeLink('wireless-earbuds', 'Wireless Earbuds', 'shop.html?category=Electronics&search=Wireless%20Earbuds', 1),
          makeLink('headphones', 'Headphones', 'shop.html?category=Electronics&search=Headphones', 2),
          makeLink('bluetooth-speakers', 'Bluetooth Speakers', 'shop.html?category=Electronics&search=Bluetooth%20Speakers', 3),
          makeLink('home-theatres', 'Home Theatres', 'shop.html?category=Electronics&search=Home%20Theatres', 4)
        ]),
        makeSubGroup('top-brands', 'Top Brands', 'fa-solid fa-star', 4, [
          makeLink('apple', 'Apple', 'shop.html?category=Electronics&search=Apple', 1),
          makeLink('samsung', 'Samsung', 'shop.html?category=Electronics&search=Samsung', 2),
          makeLink('sony', 'Sony', 'shop.html?category=Electronics&search=Sony', 3),
          makeLink('boat', 'Boat', 'shop.html?category=Electronics&search=Boat', 4)
        ])
      ]
    ),
    makeCategory(
      'fashion',
      'Fashion',
      'shop.html?category=Fashion',
      'fa-solid fa-shirt',
      2,
      [
        makeSubGroup('mens-wear', "Men's Wear", 'fa-solid fa-person', 1, [
          makeLink('t-shirts-polos', 'T-Shirts & Polos', 'shop.html?category=Fashion&search=T-Shirts%20&%20Polos', 1),
          makeLink('casual-shirts', 'Casual Shirts', 'shop.html?category=Fashion&search=Casual%20Shirts', 2),
          makeLink('jeans-trousers', 'Jeans & Trousers', 'shop.html?category=Fashion&search=Jeans%20&%20Trousers', 3)
        ]),
        makeSubGroup('womens-wear', "Women's Wear", 'fa-solid fa-person-dress', 2, [
          makeLink('kurtis-suits', 'Kurtis & Suits', 'shop.html?category=Fashion&search=Kurtis%20&%20Suits', 1),
          makeLink('western-dresses', 'Western Dresses', 'shop.html?category=Fashion&search=Western%20Dresses', 2),
          makeLink('sarees-ethnic', 'Sarees & Ethnic', 'shop.html?category=Fashion&search=Sarees%20&%20Ethnic', 3)
        ]),
        makeSubGroup('accessories', 'Accessories', 'fa-solid fa-bag-shopping', 3, [
          makeLink('handbags-clutches', 'Handbags & Clutches', 'shop.html?category=Fashion&search=Handbags%20&%20Clutches', 1),
          makeLink('watches', 'Watches', 'shop.html?category=Fashion&search=Watches', 2),
          makeLink('sunglasses', 'Sunglasses', 'shop.html?category=Fashion&search=Sunglasses', 3)
        ]),
        makeSubGroup('footwear', 'Footwear', 'fa-solid fa-shoe-prints', 4, [
          makeLink('sneakers', 'Sneakers', 'shop.html?category=Fashion&search=Sneakers', 1),
          makeLink('formal-shoes', 'Formal Shoes', 'shop.html?category=Fashion&search=Formal%20Shoes', 2),
          makeLink('sports-shoes', 'Sports Shoes', 'shop.html?category=Fashion&search=Sports%20Shoes', 3)
        ])
      ]
    ),
    makeCategory(
      'groceries',
      'Groceries',
      'shop.html?category=Groceries',
      'fa-solid fa-basket-shopping',
      3,
      [
        makeSubGroup('daily-staples', 'Daily Staples', 'fa-solid fa-bowl-rice', 1, [
          makeLink('atta-flours-sooji', 'Atta, Flours & Sooji', 'shop.html?category=Groceries&search=Atta,%20Flours%20&%20Sooji', 1),
          makeLink('rice-products', 'Rice & Rice Products', 'shop.html?category=Groceries&search=Rice%20&%20Rice%20Products', 2),
          makeLink('dals-pulses', 'Dals & Pulses', 'shop.html?category=Groceries&search=Dals%20&%20Pulses', 3)
        ]),
        makeSubGroup('beverages', 'Beverages', 'fa-solid fa-mug-hot', 2, [
          makeLink('tea-coffee', 'Tea & Coffee', 'shop.html?category=Groceries&search=Tea%20&%20Coffee', 1),
          makeLink('fruit-juices', 'Fruit Juices', 'shop.html?category=Groceries&search=Fruit%20Juices', 2),
          makeLink('energy-drinks', 'Energy Drinks', 'shop.html?category=Groceries&search=Energy%20Drinks', 3)
        ]),
        makeSubGroup('snacks', 'Snacks', 'fa-solid fa-cookie-bite', 3, [
          makeLink('biscuits-cookies', 'Biscuits & Cookies', 'shop.html?category=Groceries&search=Biscuits%20&%20Cookies', 1),
          makeLink('namkeen-chips', 'Namkeen & Chips', 'shop.html?category=Groceries&search=Namkeen%20&%20Chips', 2),
          makeLink('chocolates', 'Chocolates', 'shop.html?category=Groceries&search=Chocolates', 3)
        ]),
        makeSubGroup('oils-ghee', 'Oils & Ghee', 'fa-solid fa-bottle-droplet', 4, [
          makeLink('cooking-oils', 'Cooking Oils', 'shop.html?category=Groceries&search=Cooking%20Oils', 1),
          makeLink('ghee-vanaspati', 'Ghee & Vanaspati', 'shop.html?category=Groceries&search=Ghee%20&%20Vanaspati', 2),
          makeLink('olive-oils', 'Olive Oils', 'shop.html?category=Groceries&search=Olive%20Oils', 3)
        ])
      ]
    ),
    makeCategory(
      'home-kitchen',
      'Home & Kitchen',
      'shop.html?category=Home%20&%20Kitchen',
      'fa-solid fa-kitchen-set',
      4,
      [
        makeSubGroup('kitchen-essentials', 'Kitchen Essentials', 'fa-solid fa-kitchen-set', 1, [
          makeLink('cookware-sets', 'Cookware Sets', 'shop.html?category=Home%20&%20Kitchen&search=Cookware%20Sets', 1),
          makeLink('dinner-sets', 'Dinner Sets', 'shop.html?category=Home%20&%20Kitchen&search=Dinner%20Sets', 2),
          makeLink('storage-containers', 'Storage Containers', 'shop.html?category=Home%20&%20Kitchen&search=Storage%20Containers', 3),
          makeLink('gas-stoves', 'Gas Stoves', 'shop.html?category=Home%20&%20Kitchen&search=Gas%20Stoves', 4)
        ]),
        makeSubGroup('home-decor', 'Home Decor', 'fa-solid fa-couch', 2, [
          makeLink('wall-art-paintings', 'Wall Art & Paintings', 'shop.html?category=Home%20&%20Kitchen&search=Wall%20Art%20&%20Paintings', 1),
          makeLink('wall-clocks', 'Wall Clocks', 'shop.html?category=Home%20&%20Kitchen&search=Wall%20Clocks', 2),
          makeLink('lighting-lamps', 'Lighting & Lamps', 'shop.html?category=Home%20&%20Kitchen&search=Lighting%20&%20Lamps', 3),
          makeLink('photo-frames', 'Photo Frames', 'shop.html?category=Home%20&%20Kitchen&search=Photo%20Frames', 4)
        ]),
        makeSubGroup('cleaning-utility', 'Cleaning & Utility', 'fa-solid fa-broom', 3, [
          makeLink('mops-brooms', 'Mops & Brooms', 'shop.html?category=Home%20&%20Kitchen&search=Mops%20&%20Brooms', 1),
          makeLink('cleaning-liquids', 'Cleaning Liquids', 'shop.html?category=Home%20&%20Kitchen&search=Cleaning%20Liquids', 2),
          makeLink('garbage-bags', 'Garbage Bags', 'shop.html?category=Home%20&%20Kitchen&search=Garbage%20Bags', 3),
          makeLink('laundry-baskets', 'Laundry Baskets', 'shop.html?category=Home%20&%20Kitchen&search=Laundry%20Baskets', 4)
        ]),
        makeSubGroup('top-brands', 'Top Brands', 'fa-solid fa-star', 4, [
          makeLink('milton', 'Milton', 'shop.html?category=Home%20&%20Kitchen&search=Milton', 1),
          makeLink('prestige', 'Prestige', 'shop.html?category=Home%20&%20Kitchen&search=Prestige', 2),
          makeLink('bombay-dyeing', 'Bombay Dyeing', 'shop.html?category=Home%20&%20Kitchen&search=Bombay%20Dyeing', 3),
          makeLink('sleepwell', 'Sleepwell', 'shop.html?category=Home%20&%20Kitchen&search=Sleepwell', 4)
        ])
      ]
    ),
    makeCategory(
      'health-fitness',
      'Health & Fitness',
      'shop.html?category=Health%20&%20Fitness',
      'fa-solid fa-heart-pulse',
      5,
      [
        makeSubGroup('fitness-equipment', 'Fitness Equipment', 'fa-solid fa-dumbbell', 1, [
          makeLink('dumbbells', 'Dumbbells', 'shop.html?category=Health%20&%20Fitness&search=Dumbbells', 1),
          makeLink('yoga-mats', 'Yoga Mats', 'shop.html?category=Health%20&%20Fitness&search=Yoga%20Mats', 2),
          makeLink('resistance-bands', 'Resistance Bands', 'shop.html?category=Health%20&%20Fitness&search=Resistance%20Bands', 3),
          makeLink('treadmills', 'Treadmills', 'shop.html?category=Health%20&%20Fitness&search=Treadmills', 4)
        ]),
        makeSubGroup('health-care', 'Health Care', 'fa-solid fa-heart-pulse', 2, [
          makeLink('bp-monitors', 'BP Monitors', 'shop.html?category=Health%20&%20Fitness&search=BP%20Monitors', 1),
          makeLink('thermometers', 'Thermometers', 'shop.html?category=Health%20&%20Fitness&search=Thermometers', 2),
          makeLink('body-massagers', 'Body Massagers', 'shop.html?category=Health%20&%20Fitness&search=Massagers', 3),
          makeLink('weighing-scales', 'Weighing Scales', 'shop.html?category=Health%20&%20Fitness&search=Weighing%20Scales', 4)
        ]),
        makeSubGroup(
          'supplements',
          'Supplements',
          'fa-solid fa-capsules',
          3,
          [
            makeLink('protein-powders', 'Protein Powders', 'shop.html?category=Health%20&%20Fitness&search=Protein%20Powders', 1, {
              isVisible: true,
              matchCategory: 'Protein Powders',
              riskTag: 'restricted'
            }),
            makeLink('vitamins-minerals', 'Vitamins & Minerals', 'shop.html?category=Health%20&%20Fitness&search=Vitamins%20&%20Minerals', 2, {
              isVisible: true,
              matchCategory: 'Vitamins & Minerals',
              riskTag: 'restricted'
            }),
            makeLink('omega-3-fish-oil', 'Omega-3 & Fish Oil', 'shop.html?category=Health%20&%20Fitness&search=Omega-3%20&%20Fish%20Oil', 3, {
              isVisible: true,
              matchCategory: 'Omega-3 & Fish Oil',
              riskTag: 'restricted'
            }),
            makeLink('immunity-boosters', 'Immunity Boosters', 'shop.html?category=Health%20&%20Fitness&search=Immunity%20Boosters', 4, {
              isVisible: true,
              matchCategory: 'Immunity Boosters',
              riskTag: 'restricted'
            })
          ],
          {
            isVisible: true,
            matchCategory: 'Supplements',
            riskTag: 'restricted'
          }
        ),
        makeSubGroup('shop-by-goal', 'Shop by Goal', 'fa-solid fa-bullseye', 4, [
          makeLink('muscle-building', 'Muscle Building', 'shop.html?category=Health%20&%20Fitness&search=Muscle%20Building', 1, {
            isVisible: true,
            matchCategory: 'Muscle Building',
            riskTag: 'ads_sensitive'
          }),
          makeLink('weight-loss', 'Weight Loss', 'shop.html?category=Health%20&%20Fitness&search=Weight%20Loss', 2, {
            isVisible: true,
            matchCategory: 'Weight Loss',
            riskTag: 'ads_sensitive'
          }),
          makeLink('daily-wellness', 'Daily Wellness', 'shop.html?category=Health%20&%20Fitness&search=Daily%20Wellness', 3, {
            isVisible: true,
            riskTag: 'standard'
          }),
          makeLink('sports-nutrition', 'Sports Nutrition', 'shop.html?category=Health%20&%20Fitness&search=Sports%20Nutrition', 4, {
            isVisible: true,
            matchCategory: 'Sports Nutrition',
            riskTag: 'restricted'
          })
        ])
      ]
    ),
    makeCategory(
      'appliances',
      'Appliances',
      'shop.html?category=Appliances',
      'fa-solid fa-blender',
      6,
      [
        makeSubGroup('kitchen-appliances', 'Kitchen Appliances', 'fa-solid fa-blender', 1, [
          makeLink('mixer-grinders', 'Mixer Grinders', 'shop.html?category=Appliances&search=Mixer%20Grinders', 1),
          makeLink('air-fryers', 'Air Fryers', 'shop.html?category=Appliances&search=Air%20Fryers', 2),
          makeLink('microwave-ovens', 'Microwave Ovens', 'shop.html?category=Appliances&search=Microwave%20Ovens', 3),
          makeLink('induction-cooktops', 'Induction Cooktops', 'shop.html?category=Appliances&search=Induction%20Cooktops', 4)
        ]),
        makeSubGroup('large-appliances', 'Large Appliances', 'fa-solid fa-snowflake', 2, [
          makeLink('refrigerators', 'Refrigerators', 'shop.html?category=Appliances&search=Refrigerators', 1),
          makeLink('washing-machines', 'Washing Machines', 'shop.html?category=Appliances&search=Washing%20Machines', 2),
          makeLink('air-conditioners', 'Air Conditioners', 'shop.html?category=Appliances&search=Air%20Conditioners', 3),
          makeLink('dishwashers', 'Dishwashers', 'shop.html?category=Appliances&search=Dishwashers', 4)
        ]),
        makeSubGroup('small-appliances', 'Small Appliances', 'fa-solid fa-bolt', 3, [
          makeLink('electric-kettles', 'Electric Kettles', 'shop.html?category=Appliances&search=Electric%20Kettles', 1),
          makeLink('toasters', 'Toasters', 'shop.html?category=Appliances&search=Toasters', 2),
          makeLink('electric-irons', 'Electric Irons', 'shop.html?category=Appliances&search=Electric%20Irons', 3),
          makeLink('table-ceiling-fans', 'Table & Ceiling Fans', 'shop.html?category=Appliances&search=Table%20&%20Ceiling%20Fans', 4)
        ]),
        makeSubGroup('premium-brands', 'Premium Brands', 'fa-solid fa-certificate', 4, [
          makeLink('samsung', 'Samsung', 'shop.html?category=Appliances&search=Samsung', 1),
          makeLink('lg', 'LG', 'shop.html?category=Appliances&search=LG', 2),
          makeLink('whirlpool', 'Whirlpool', 'shop.html?category=Appliances&search=Whirlpool', 3),
          makeLink('phillips', 'Phillips', 'shop.html?category=Appliances&search=Phillips', 4)
        ])
      ]
    ),
    makeCategory(
      'beauty',
      'Beauty',
      'shop.html?category=Beauty',
      'fa-solid fa-wand-magic-sparkles',
      7,
      [
        makeSubGroup('skin-care', 'Skin Care', 'fa-solid fa-face-smile', 1, [
          makeLink('face-creams', 'Face Creams', 'shop.html?category=Beauty&search=Face%20Creams', 1),
          makeLink('face-wash', 'Face Wash', 'shop.html?category=Beauty&search=Face%20Wash', 2),
          makeLink('sunscreen', 'Sunscreen', 'shop.html?category=Beauty&search=Sunscreen', 3),
          makeLink('moisturizers', 'Moisturizers', 'shop.html?category=Beauty&search=Moisturizers', 4)
        ]),
        makeSubGroup('hair-care', 'Hair Care', 'fa-solid fa-scissors', 2, [
          makeLink('shampoo-conditioners', 'Shampoo & Conditioners', 'shop.html?category=Beauty&search=Shampoo%20&%20Conditioners', 1),
          makeLink('hair-oils', 'Hair Oils', 'shop.html?category=Beauty&search=Hair%20Oils', 2),
          makeLink('hair-dryers', 'Hair Dryers', 'shop.html?category=Beauty&search=Hair%20Dryers', 3),
          makeLink('straighteners', 'Straighteners', 'shop.html?category=Beauty&search=Straighteners', 4)
        ]),
        makeSubGroup('grooming', 'Grooming', 'fa-solid fa-spray-can-sparkles', 3, [
          makeLink('trimmers-shavers', 'Trimmers & Shavers', 'shop.html?category=Beauty&search=Trimmers%20&%20Shavers', 1),
          makeLink('perfumes-deos', 'Perfumes & Deos', 'shop.html?category=Beauty&search=Perfumes%20&%20Deos', 2),
          makeLink('makeup-kits', 'Makeup Kits', 'shop.html?category=Beauty&search=Makeup%20Kits', 3),
          makeLink('lipsticks', 'Lipsticks', 'shop.html?category=Beauty&search=Lipsticks', 4)
        ]),
        makeSubGroup('luxury-beauty', 'Luxury Beauty', 'fa-solid fa-crown', 4, [
          makeLink('loreal-paris', "L'Oreal Paris", "shop.html?category=Beauty&search=L'Oreal%20Paris", 1),
          makeLink('lakme', 'Lakme', 'shop.html?category=Beauty&search=Lakme', 2),
          makeLink('maybelline', 'Maybelline', 'shop.html?category=Beauty&search=Maybelline', 3),
          makeLink('nivea', 'Nivea', 'shop.html?category=Beauty&search=Nivea', 4)
        ])
      ]
    ),
    makeCategory(
      'toys',
      'Toys',
      'shop.html?category=Toys',
      'fa-solid fa-puzzle-piece',
      8,
      [
        makeSubGroup('educational', 'Educational', 'fa-solid fa-puzzle-piece', 1, [
          makeLink('learning-toys', 'Learning Toys', 'shop.html?category=Toys&search=Learning%20Toys', 1),
          makeLink('puzzles-cubes', 'Puzzles & Cubes', 'shop.html?category=Toys&search=Puzzles%20&%20Cubes', 2),
          makeLink('stem-science-kits', 'STEM & Science Kits', 'shop.html?category=Toys&search=STEM%20&%20Science%20Kits', 3),
          makeLink('art-craft', 'Art & Craft', 'shop.html?category=Toys&search=Art%20&%20Craft', 4)
        ]),
        makeSubGroup('action-fun', 'Action & Fun', 'fa-solid fa-car-side', 2, [
          makeLink('remote-control-cars', 'Remote Control Cars', 'shop.html?category=Toys&search=Remote%20Control%20Cars', 1),
          makeLink('action-figures', 'Action Figures', 'shop.html?category=Toys&search=Action%20Figures', 2),
          makeLink('soft-toys-teddies', 'Soft Toys & Teddies', 'shop.html?category=Toys&search=Soft%20Toys%20&%20Teddies', 3),
          makeLink('dolls-houses', 'Dolls & Houses', 'shop.html?category=Toys&search=Dolls%20&%20Houses', 4)
        ]),
        makeSubGroup('baby-care', 'Baby Care', 'fa-solid fa-baby', 3, [
          makeLink('rattles-teethers', 'Rattles & Teethers', 'shop.html?category=Toys&search=Rattles%20&%20Teethers', 1),
          makeLink('diapers-wipes', 'Diapers & Wipes', 'shop.html?category=Toys&search=Diapers%20&%20Wipes', 2),
          makeLink('strollers-walkers', 'Strollers & Walkers', 'shop.html?category=Toys&search=Strollers%20&%20Walkers', 3),
          makeLink('bathing-needs', 'Bathing Needs', 'shop.html?category=Toys&search=Bathing%20Needs', 4)
        ]),
        makeSubGroup('shop-by-age', 'Shop by Age', 'fa-solid fa-child', 4, [
          makeLink('0-2-years', '0 - 2 Years', 'shop.html?category=Toys&search=0%20-%202%20Years', 1),
          makeLink('3-5-years', '3 - 5 Years', 'shop.html?category=Toys&search=3%20-%205%20Years', 2),
          makeLink('6-9-years', '6 - 9 Years', 'shop.html?category=Toys&search=6%20-%209%20Years', 3),
          makeLink('10-plus-years', '10+ Years', 'shop.html?category=Toys&search=10+%20Years', 4)
        ])
      ]
    ),
    makeCategory(
      'todays-deals',
      "Today's Deals",
      'deals.html',
      'fa-solid fa-bolt',
      9,
      [],
      { matchCategory: '', navType: 'link' }
    ),
    makeCategory(
      'blog',
      'Blog',
      'blog.html',
      'fa-solid fa-blog',
      10,
      [],
      { matchCategory: '', navType: 'link' }
    )
  ];
}

function getDefaultHomeSections() {
  return [
    { key: 'announcement_bar', label: 'Announcement Bar', order: 1, isVisible: true },
    { key: 'hero_slider', label: 'Hero Slider', order: 2, isVisible: true },
    { key: 'category_strip', label: 'Category Strip', order: 3, isVisible: true },
    { key: 'featured_products', label: 'Featured Products', order: 4, isVisible: true },
    { key: 'offer_banners', label: 'Offer & Promo Banners', order: 5, isVisible: true },
    { key: 'deals_section', label: 'Deals Section', order: 6, isVisible: true },
    { key: 'footer_trust_badges', label: 'Trust Badges', order: 7, isVisible: true },
    { key: 'blog_section', label: 'Blog Section', order: 8, isVisible: true }
  ];
}

function getCoreEnabledKeywords() {
  return [
    { keyword: 'protein powder', enabled: true, riskTag: 'restricted', note: 'Health supplement keyword (payment/ad restricted)', isCustom: false },
    { keyword: 'immunity booster', enabled: true, riskTag: 'restricted', note: 'Medical/health claim keyword (payment/ad restricted)', isCustom: false },
    { keyword: 'whey', enabled: true, riskTag: 'restricted', note: 'Supplement ingredient keyword', isCustom: false },
    { keyword: 'creatine', enabled: true, riskTag: 'restricted', note: 'Sports supplement keyword', isCustom: false },
    { keyword: 'multivitamin', enabled: true, riskTag: 'restricted', note: 'Vitamin/supplement keyword', isCustom: false },
    { keyword: 'fat burner', enabled: true, riskTag: 'ads_sensitive', note: 'Weight-loss claim keyword', isCustom: false },
    { keyword: 'steroid', enabled: true, riskTag: 'restricted', note: 'Prohibited substance keyword', isCustom: false },
    { keyword: 'vape', enabled: true, riskTag: 'restricted', note: 'Prohibited vaping/e-cigarette keyword', isCustom: false },
    { keyword: 'e-cigarette', enabled: true, riskTag: 'restricted', note: 'Prohibited tobacco/vaping keyword', isCustom: false },
    { keyword: 'tobacco', enabled: true, riskTag: 'restricted', note: 'Prohibited tobacco keyword', isCustom: false },
    { keyword: 'alcohol', enabled: true, riskTag: 'restricted', note: 'Prohibited alcohol keyword', isCustom: false },
    { keyword: 'sexual wellness', enabled: true, riskTag: 'restricted', note: 'Restricted adult/wellness keyword', isCustom: false },
    { keyword: 'prescription', enabled: true, riskTag: 'restricted', note: 'Restricted pharmacy/prescription keyword', isCustom: false }
  ];
}

function getDefaultBlockedKeywords() {
  return [
    ...getCoreEnabledKeywords().map((entry) => ({ ...entry, enabled: false })),
    { keyword: 'supplement', enabled: false, riskTag: 'restricted', note: 'Broad — may hide general wellness accessories or food items', isCustom: false },
    { keyword: 'protein', enabled: false, riskTag: 'restricted', note: 'Broad — may hide peanut butter or grocery items', isCustom: false },
    { keyword: 'adult', enabled: false, riskTag: 'ads_sensitive', note: 'Broad — may hide adult-size apparel, cycles, or games', isCustom: false },
    { keyword: 'medicine', enabled: false, riskTag: 'restricted', note: 'Broad — may hide first-aid kits or thermometers', isCustom: false },
    { keyword: 'first copy', enabled: false, riskTag: 'restricted', note: 'Counterfeit indicator — enable if auditing third-party copy', isCustom: false },
    { keyword: 'fireworks', enabled: false, riskTag: 'restricted', note: 'Hazardous goods keyword — enable during festive catalog audits', isCustom: false },
    { keyword: 'pepper spray', enabled: false, riskTag: 'restricted', note: 'Self-defense weapon keyword — restricted by payment gateways', isCustom: false }
  ];
}

function getDefaultSocialLinks() {
  return [
    {
      key: 'facebook',
      label: 'Facebook',
      icon: 'fab fa-facebook-f',
      href: 'https://www.facebook.com/share/17SLet7eAH/',
      isVisible: true,
      order: 1
    },
    {
      key: 'instagram',
      label: 'Instagram',
      icon: 'fab fa-instagram',
      href: 'https://www.instagram.com/zionbazaar?igsh=cHg4ZmV6NHBtbXQ5',
      isVisible: true,
      order: 2
    },
    {
      key: 'youtube',
      label: 'YouTube',
      icon: 'fab fa-youtube',
      href: 'https://www.youtube.com/@ZionBazaar/',
      isVisible: true,
      order: 3
    }
  ];
}

function getDefaultStoreIdentity() {
  return {
    storeName: 'ZionBazaar',
    supportEmail: 'support@zionbazaar.in',
    supportPhone: '+91-8530483318',
    address: '2484 Zion Bazaar, Bhiwandi City, 421302, IND',
    copyrightText: '© 2026 ZionBazaar. All Rights Reserved.',
    whatsappEnabled: false,
    whatsappNumber: '918530483318',
    whatsappMessage: 'Hi ZionBazaar! I need help with an order.',
    socialLinks: getDefaultSocialLinks()
  };
}

function getDefaultPopupOffer() {
  return {
    isVisible: false,
    title: 'Welcome to ZionBazaar!',
    subtitle: 'Unlock exclusive savings on electronics, fashion & daily essentials.',
    imageUrl: '',
    couponCode: '',
    ctaText: 'Shop Deals',
    ctaHref: 'deals.html',
    frequencyHours: 24,
    delaySeconds: 3,
    startAt: null,
    endAt: null,
    riskTag: 'standard'
  };
}

function getDefaultFlashSale() {
  return {
    isVisible: false,
    title: 'Flash Sale Live Now!',
    badgeText: 'LIMITED TIME',
    endAt: null,
    ctaText: 'Grab Deals',
    ctaHref: 'deals.html',
    bgColor: '#0f172a',
    textColor: '#f8fafc',
    categoryFilter: ''
  };
}

function getDefaultMaintenanceMode() {
  return {
    enabled: false,
    title: 'We’ll Be Back Soon!',
    message: 'We are currently performing scheduled store maintenance. Please check back shortly.',
    expectedBackText: 'Back online shortly',
    allowCheckoutBypass: false
  };
}

function getDefaultCheckoutRules() {
  return {
    codEnabled: true,
    onlineEnabled: true,
    minOrderAmount: 0,
    maxCodAmount: 0,
    codFee: 0,
    freeShippingThreshold: 0,
    checkoutNotice: ''
  };
}

function getDefaultTrustBadges() {
  return [
    {
      key: 'free_delivery',
      icon: 'fa-solid fa-truck-fast',
      title: 'Free Delivery',
      subtitle: 'Fast doorstep shipping on eligible orders across India.',
      order: 1,
      isVisible: true
    },
    {
      key: 'secure_payments',
      icon: 'fa-solid fa-shield-halved',
      title: 'Secure Payments',
      subtitle: 'Your transactions are protected with industry-leading encryption.',
      order: 2,
      isVisible: true
    },
    {
      key: 'easy_returns',
      icon: 'fa-solid fa-rotate-left',
      title: 'Easy Returns',
      subtitle: 'Hassle-free returns process for your peace of mind.',
      order: 3,
      isVisible: true
    },
    {
      key: 'fast_support',
      icon: 'fa-solid fa-headset',
      title: 'Fast Support',
      subtitle: 'Dedicated customer support ready to help with every order.',
      order: 4,
      isVisible: true
    }
  ];
}

function getDefaultFeaturedConfig() {
  return {
    mode: 'auto_newest',
    pinnedProductIds: [],
    limit: 8
  };
}

function getDefaultSeoMeta() {
  return {
    homeTitle: 'ZionBazaar - Trusted Online Shopping Marketplace',
    homeDescription: 'Shop electronics, fashion, groceries, home essentials, beauty, and daily deals at ZionBazaar.',
    ogImageUrl: '',
    robotsIndex: true
  };
}

function getDefaultAppBanner() {
  return {
    isVisible: false,
    title: 'Get the ZionBazaar Android App',
    subtitle: 'Faster checkout, live order tracking & app-only deals.',
    buttonText: 'Download App',
    playStoreUrl: '',
    minVersionNote: ''
  };
}

function getDefaultRewardAdBanner() {
  return {
    isVisible: true,
    badgeText: 'BONUS REWARD',
    title: 'Unlock an Instant Coupon',
    subtitle: 'Watch a quick sponsor clip and claim your discount code.',
    buttonText: 'Watch Ad & Unlock Special Coupon',
    showOnWeb: true,
    showOnApp: true
  };
}

function getDefaultSpecDefaults() {
  return {
    defaultInitialSpecRows: 8,
    globalShowSpecSearch: true,
    globalShowOriginBadge: true
  };
}

function getDefaultSiteConfigDoc() {
  return {
    key: 'default',
    navTree: getDefaultNavTree(),
    homeSections: getDefaultHomeSections(),
    announcementBar: {
      isVisible: false,
      text: 'Mega Festive Sale — Free Shipping on Orders Above ₹500!',
      href: 'deals.html',
      bgColor: '#0f172a',
      textColor: '#38bdf8'
    },
    footerControls: {
      showPaymentBadges: true,
      showSocialLinks: true,
      customLinks: []
    },
    blockedKeywords: getDefaultBlockedKeywords(),
    storeIdentity: getDefaultStoreIdentity(),
    popupOffer: getDefaultPopupOffer(),
    flashSale: getDefaultFlashSale(),
    maintenanceMode: getDefaultMaintenanceMode(),
    checkoutRules: getDefaultCheckoutRules(),
    shippingEngine: getDefaultShippingEngineConfig(),
    trustBadges: getDefaultTrustBadges(),
    featuredConfig: getDefaultFeaturedConfig(),
    seoMeta: getDefaultSeoMeta(),
    appBanner: getDefaultAppBanner(),
    rewardAdBanner: getDefaultRewardAdBanner(),
    specDefaults: getDefaultSpecDefaults(),
    configVersion: 1
  };
}

function withSiteConfigDefaults(rawConfig = {}) {
  const src = typeof rawConfig?.toObject === 'function' ? rawConfig.toObject() : { ...(rawConfig || {}) };
  const defaultStoreIdentity = getDefaultStoreIdentity();
  const rawIdentity = src.storeIdentity && typeof src.storeIdentity === 'object' ? src.storeIdentity : {};

  return {
    ...src,
    storeIdentity: {
      ...defaultStoreIdentity,
      ...rawIdentity,
      socialLinks: Array.isArray(rawIdentity.socialLinks)
        ? rawIdentity.socialLinks
        : defaultStoreIdentity.socialLinks
    },
    popupOffer: {
      ...getDefaultPopupOffer(),
      ...(src.popupOffer && typeof src.popupOffer === 'object' ? src.popupOffer : {})
    },
    flashSale: {
      ...getDefaultFlashSale(),
      ...(src.flashSale && typeof src.flashSale === 'object' ? src.flashSale : {})
    },
    maintenanceMode: {
      ...getDefaultMaintenanceMode(),
      ...(src.maintenanceMode && typeof src.maintenanceMode === 'object' ? src.maintenanceMode : {})
    },
    checkoutRules: {
      ...getDefaultCheckoutRules(),
      ...(src.checkoutRules && typeof src.checkoutRules === 'object' ? src.checkoutRules : {})
    },
    shippingEngine: getEffectiveShippingConfig(src.shippingEngine || {}),
    trustBadges: Array.isArray(src.trustBadges)
      ? src.trustBadges
      : getDefaultTrustBadges(),
    featuredConfig: {
      ...getDefaultFeaturedConfig(),
      ...(src.featuredConfig && typeof src.featuredConfig === 'object' ? src.featuredConfig : {}),
      pinnedProductIds: Array.isArray(src.featuredConfig?.pinnedProductIds)
        ? src.featuredConfig.pinnedProductIds
        : []
    },
    seoMeta: {
      ...getDefaultSeoMeta(),
      ...(src.seoMeta && typeof src.seoMeta === 'object' ? src.seoMeta : {})
    },
    appBanner: {
      ...getDefaultAppBanner(),
      ...(src.appBanner && typeof src.appBanner === 'object' ? src.appBanner : {})
    },
    rewardAdBanner: {
      ...getDefaultRewardAdBanner(),
      ...(src.rewardAdBanner && typeof src.rewardAdBanner === 'object' ? src.rewardAdBanner : {})
    },
    specDefaults: {
      ...getDefaultSpecDefaults(),
      ...(src.specDefaults && typeof src.specDefaults === 'object' ? src.specDefaults : {})
    }
  };
}

function getDefaultFaqs() {
  return [
    {
      question: 'How long does delivery take?',
      answerHtml: '<p>Standard All-India delivery typically arrives within <strong>2–6 business days</strong>. Eligible local pincodes also qualify for Same-Day Local Fast Delivery shown at checkout.</p>',
      category: 'Delivery',
      order: 1,
      isVisible: true
    },
    {
      question: 'What is your return and refund policy?',
      answerHtml: '<p>We offer a hassle-free returns process on eligible items. Please review full eligibility and timelines on our <a href="refund-and-returns-policy.html">Refund and Returns Policy</a> page.</p>',
      category: 'Returns',
      order: 2,
      isVisible: true
    },
    {
      question: 'What payment methods are accepted?',
      answerHtml: '<p>You can pay securely online via <strong>UPI, Credit/Debit Cards, NetBanking, and Wallets</strong> powered by Razorpay, or choose <strong>Cash on Delivery (COD)</strong> where enabled.</p>',
      category: 'Payments',
      order: 3,
      isVisible: true
    },
    {
      question: 'Is Cash on Delivery (COD) available on every order?',
      answerHtml: '<p>COD availability depends on your delivery pincode and configured order value limits shown during checkout.</p>',
      category: 'Payments',
      order: 4,
      isVisible: true
    },
    {
      question: 'How can I track my order?',
      answerHtml: '<p>Sign in and open <a href="my-orders.html">My Orders</a> to view live shipment milestones, courier details, and your tracking number once dispatched.</p>',
      category: 'Order Tracking',
      order: 5,
      isVisible: true
    },
    {
      question: 'How do I contact ZionBazaar support?',
      answerHtml: '<p>Reach our team anytime at <a href="contact.html">Contact Us</a>, email <strong>support@zionbazaar.in</strong>, or call <strong>+91-8530483318</strong>.</p>',
      category: 'Contact',
      order: 6,
      isVisible: true
    }
  ];
}

function getDefaultBanners() {
  return [
    {
      title: 'Mega Festive Sale — UP TO 70% OFF',
      subtitle: 'Shop the best deals on electronics, fashion, grocery & beauty products.',
      badgeText: 'Mega Festive Sale',
      ctaText: 'Shop Now',
      ctaHref: 'shop.html',
      imageUrl: 'https://images.unsplash.com/photo-1526178613552-2b45c6c302f0?q=80&w=2070',
      mobileImageUrl: '',
      placement: 'hero_slider',
      categoryScope: '',
      order: 1,
      isVisible: true,
      riskTag: 'standard',
      bgGradient: ''
    },
    {
      title: 'Latest Fashion Trends',
      subtitle: 'Grab hot fashion deals starting at ₹29 only!',
      badgeText: 'Trending',
      ctaText: 'Explore Fashion',
      ctaHref: 'shop.html?category=Fashion',
      imageUrl: 'https://images.unsplash.com/photo-1483985988355-763728e1935b?q=80&w=2070',
      mobileImageUrl: '',
      placement: 'hero_slider',
      categoryScope: 'Fashion',
      order: 2,
      isVisible: true,
      riskTag: 'standard',
      bgGradient: ''
    },
    {
      title: 'Home & Kitchen Essentials',
      subtitle: 'Upgrade your lifestyle with big discounts.',
      badgeText: 'Best Deals',
      ctaText: 'View Deals',
      ctaHref: 'deals.html',
      imageUrl: 'https://images.unsplash.com/photo-1556742111-a301076d9d18?q=80&w=2070',
      mobileImageUrl: '',
      placement: 'hero_slider',
      categoryScope: 'Home & Kitchen',
      order: 3,
      isVisible: true,
      riskTag: 'standard',
      bgGradient: ''
    },
    {
      title: 'Flat 30% Off on Health Products',
      subtitle: 'Special Offer',
      badgeText: 'Special Offer',
      ctaText: 'Shop Now',
      ctaHref: 'shop.html?category=Health%20&%20Fitness',
      imageUrl: '',
      mobileImageUrl: '',
      placement: 'home_mid_banner',
      categoryScope: 'Health & Fitness',
      order: 1,
      isVisible: true,
      riskTag: 'ads_sensitive',
      bgGradient: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)'
    }
  ];
}

function getDefaultBlogPosts() {
  return [
    {
      title: 'Top 10 Destinations for Your Next Trip',
      slug: 'top-10-destinations-for-your-next-trip',
      category: 'Travel',
      author: 'ZionBazaar Editorial',
      readTime: '5 min read',
      coverImage: 'https://images.unsplash.com/photo-1503220317375-aaad61436b1b?q=80&w=2070',
      summary: 'Explore breathtaking travel spots around the world and plan your perfect weekend getaway today.',
      contentHtml: '',
      contentType: 'static_link',
      staticHref: './blog-travel.html',
      order: 1,
      isVisible: true,
      isFeatured: true,
      tags: ['travel', 'destinations', '2025'],
      riskTag: 'standard'
    },
    {
      title: 'Best Gym Workouts for Building Muscle',
      slug: 'best-gym-workouts-for-building-muscle',
      category: 'Gym',
      author: 'ZionBazaar Editorial',
      readTime: '6 min read',
      coverImage: 'https://images.unsplash.com/photo-1517836357463-d25dfeac3438?q=80&w=2070',
      summary: 'Maximize your workout potential and hit your fitness goals faster with these expert-backed routines.',
      contentHtml: '',
      contentType: 'static_link',
      staticHref: './blog-gym.html',
      order: 2,
      isVisible: true,
      isFeatured: true,
      tags: ['gym', 'workouts', 'fitness'],
      riskTag: 'standard'
    },
    {
      title: 'Seasonal Fashion Trends You Need to Try',
      slug: 'seasonal-fashion-trends-you-need-to-try',
      category: 'Fashion',
      author: 'ZionBazaar Editorial',
      readTime: '4 min read',
      coverImage: 'https://images.unsplash.com/photo-1490481651871-ab68de25d43d?q=80&w=2070',
      summary: 'Stay ahead of the curve and elevate your wardrobe with our latest insights on must-have styles.',
      contentHtml: '',
      contentType: 'static_link',
      staticHref: './blog-fashion.html',
      order: 3,
      isVisible: true,
      isFeatured: true,
      tags: ['fashion', 'style', 'trends'],
      riskTag: 'standard'
    },
    {
      title: 'Himalaya Total Care Baby Pants Review',
      slug: 'himalaya-total-care-baby-pants-review',
      category: 'Baby Care',
      author: 'ZionBazaar Editorial',
      readTime: '4 min read',
      coverImage: 'https://images.unsplash.com/photo-1555252333-9f8e92e65df9?q=80&w=2070',
      summary: 'Discover why Himalaya Total Care Baby Pants are a top choice for comfort and absorbency.',
      contentHtml: '',
      contentType: 'static_link',
      staticHref: './blog-himalaya-diaper.html',
      order: 4,
      isVisible: true,
      isFeatured: true,
      tags: ['baby care', 'diapers', 'review'],
      riskTag: 'standard'
    },
    {
      title: 'Must-Have Gadgets for 2025',
      slug: 'must-have-gadgets-for-2025',
      category: 'Tech',
      author: 'ZionBazaar Editorial',
      readTime: '5 min read',
      coverImage: 'https://images.unsplash.com/photo-1498049794561-7780e7231661?q=80&w=2070',
      summary: 'Stay ahead of the curve with our top picks for the most innovative and useful tech gadgets this year.',
      contentHtml: '',
      contentType: 'static_link',
      staticHref: './blog-tech.html',
      order: 5,
      isVisible: true,
      isFeatured: true,
      tags: ['tech', 'gadgets', '2025'],
      riskTag: 'standard'
    },
    {
      title: 'Revamp Your Kitchen on a Budget',
      slug: 'revamp-your-kitchen-on-a-budget',
      category: 'Home Decor',
      author: 'ZionBazaar Editorial',
      readTime: '4 min read',
      coverImage: 'https://images.unsplash.com/photo-1556911220-e15b29be8c8f?q=80&w=2070',
      summary: 'Transform your cooking space into a modern paradise with these simple, effective, and affordable decor tips.',
      contentHtml: '',
      contentType: 'static_link',
      staticHref: './blog-home-decor.html',
      order: 6,
      isVisible: true,
      isFeatured: true,
      tags: ['home decor', 'kitchen', 'diy'],
      riskTag: 'standard'
    }
  ];
}

module.exports = {
  getDefaultNavTree,
  getDefaultHomeSections,
  getCoreEnabledKeywords,
  getDefaultBlockedKeywords,
  getDefaultSocialLinks,
  getDefaultStoreIdentity,
  getDefaultPopupOffer,
  getDefaultFlashSale,
  getDefaultMaintenanceMode,
  getDefaultCheckoutRules,
  getDefaultTrustBadges,
  getDefaultFeaturedConfig,
  getDefaultSeoMeta,
  getDefaultAppBanner,
  getDefaultRewardAdBanner,
  getDefaultSiteConfigDoc,
  withSiteConfigDefaults,
  getDefaultBanners,
  getDefaultBlogPosts,
  getDefaultFaqs
};
